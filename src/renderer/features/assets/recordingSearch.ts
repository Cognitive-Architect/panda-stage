import type { AudioAsset } from '../../../domain/models';
import { recordingPermission, requireRecording, type EventSound } from '../../../domain/services/EventSoundService';
import { findAudioWindow, readAuditionPcm, referenceWindow, type RecordingMatch, type SoundTrait } from '../../../shared/audio-recording-window';
import type { FlaLibraryOperation, FlaLibraryResult } from '../../../shared/fla-library-api';
import type { EditorProjectSnapshot } from '../../stores/EditorProjectStore';

type Page = Extract<FlaLibraryResult, {kind:'media'}>;
export type LibraryRecording = Page['items'][number];
type Invoke = (operation: FlaLibraryOperation) => Promise<FlaLibraryResult | null>;
type Source = { kind:'project'; assetId:string } | { kind:'library'; relativePath:string };
export type Match = RecordingMatch & { name:string; version:string; source:Source };
type Checked = {
  name:string; source:Source; version?:string; durationMs?:number; checkedMs:number;
  permission:'allowed'|'restricted'|'unknown'|'preview'; reason?:string;
};
export type RecordingReport = { checked:Checked[]; matches:Match[]; skipped:number; complete:boolean };
type Request = {
  purpose?:string; trait:SoundTrait; assetIds?:string[];
  reference?: Pick<EventSound,'assetId'|'range'|'version'>;
};
type Library = { onlyReference?:boolean; search:string; invoke:Invoke; reference?: { pcm:Float32Array; relativePath:string } };
type Options = {
  read:(asset:AudioAsset) => Promise<Float32Array>;
  live:() => boolean; library?:Library;
  progress?:(count:number) => void;
};

export async function readRecording(snapshot:EditorProjectSnapshot, asset:AudioAsset) {
  if (!asset.sha256) throw Error('缺少文件版本。');
  const response = await window.pandaStage.assets.readAudio({ projectRoot:snapshot.projectRoot, assetId:asset.id, sha256:asset.sha256 });
  if (!response.ok || response.assetId !== asset.id) throw Error('录音缺失、受限或文件已更换。');
  const context = new OfflineAudioContext(1,1,24000);
  const buffer = await context.decodeAudioData(new Uint8Array(response.bytes).buffer);
  const samples = buffer.getChannelData(0);
  if (buffer.numberOfChannels > 1) {
    for (let c=1;c<buffer.numberOfChannels;c++) {
      const channel = buffer.getChannelData(c);
      for (let i=0;i<samples.length;i++) samples[i]! += channel[i]!;
    }
    for (let i=0;i<samples.length;i++) samples[i]! /= buffer.numberOfChannels;
  }
  return samples;
}

function byPurpose(asset: AudioAsset, purpose:string) {
  const role = { bgm:'配乐', sfx:'音效', dialogue:'对白', uncategorized:'未分类' }[asset.usage ?? 'uncategorized'];
  return [asset.name, role, asset.usage, ...asset.keywords ?? []].some(value => value?.toLowerCase().includes(purpose));
}

export async function searchRecordings(snapshot:EditorProjectSnapshot, request:Request, options:Options):Promise<RecordingReport> {
  const { project } = snapshot, { library } = options;
  const checked:Checked[] = [], matches:Match[] = [];
  const check = () => { if (!options.live()) throw Error('工程或查找范围已变化。'); };
  const purpose = request.purpose?.trim().toLowerCase() ?? '';
  const ref = request.reference;
  let reference = library?.reference && referenceWindow(library.reference.pcm);
  if (ref) {
    const asset = requireRecording(project,ref.assetId,ref.version);
    const samples = await options.read(asset);
    check();
    if (ref.range.startMs >= ref.range.endMs || ref.range.endMs*24 > samples.length + 12 || ref.range.endMs-ref.range.startMs > 20000)
      throw Error('请选择原录音内不超过 20 秒的参考段。');
    reference = referenceWindow(samples.subarray(ref.range.startMs*24,ref.range.endMs*24));
  }
  const report = (row:Checked, match?:RecordingMatch) => {
    checked.push(row);
    if (match && row.version) matches.push({ ...match, source:row.source, name:row.name, version:row.version });
    options.progress?.(checked.length);
  };
  const selected = request.assetIds ? new Set(request.assetIds) : undefined;
  if (ref) selected?.delete(ref.assetId);
  for (const asset of project.assets) {
    if (asset.kind !== 'audio' || (selected && !selected.delete(asset.id)) || ref?.assetId === asset.id) continue;
    check();
    const row:Checked = { name:asset.name, source:{kind:'project',assetId:asset.id}, version:asset.sha256,
      permission:recordingPermission(project,asset), durationMs:asset.durationMs, checkedMs:0 };
    if (row.permission === 'restricted') { report({...row,reason:'工程使用受限'}); continue; }
    if (purpose && !byPurpose(asset,purpose)) { report({...row,reason:'用途或名称未命中'}); continue; }
    if (!asset.sha256 || !asset.durationMs) { report({...row,reason:'时长或版本待核'}); continue; }
    try {
      const samples = await options.read(asset);
      check();
      row.checkedMs = Math.round(samples.length / 24);
      const found = findAudioWindow(samples,0,request.trait,reference);
      if (row.checkedMs < asset.durationMs) row.reason = '余段未解码';
      else if (!found) row.reason = '未检测到明显声音';
      report(row,found);
    } catch { check(); report({...row,reason:'原录音不可读或版本已变'}); }
  }
  for (const assetId of selected ?? []) report({ name:'指定来源',source:{kind:'project',assetId},permission:'unknown',checkedMs:0,reason:'未找到录音' });
  let skipped=0, complete=true;
  if (library && !library.onlyReference) {
    const { invoke } = library;
    const overlap = Math.min(10000,Math.max(2000,Math.round((reference?.features.seconds ?? 2)*1000)));
    let offset = 0;
    for (;;) {
      check();
      const page = await invoke({ kind:'media',filter:'audio',search:library.search,offset }).catch(()=>null);
      check();
      if (page?.kind !== 'media') { complete=false; break; }
      skipped=Math.max(skipped,page.skipped);
      for (let i=0;i<page.items.length;i+=12) {
        const batch=page.items.slice(i,i+12).filter(row=>row.relativePath !== library.reference?.relativePath);
        const candidates=batch.filter(row=>!row.availability).map(({relativePath,sourceVersion})=>({relativePath,sourceVersion}));
        const usage = purpose && candidates.length ? await invoke({ kind:'audio-purpose',purpose,candidates }).catch(()=>null) : undefined;
        check();
        for (const item of batch) {
          const { relativePath }=item;
          const row:Checked = {name:relativePath.split('/').at(-1)!,source:{kind:'library',relativePath},
            version:item.sourceVersion, permission:'preview', checkedMs:0};
          if (item.availability) { report({...row,reason:'原录音未到本机'}); continue; }
          if (purpose && (usage?.kind!=='audio-purpose' || !usage.results.some(r=>r.item.relativePath===relativePath))) {
            report({...row,reason:usage?.kind==='audio-purpose' && !usage.skipped ? '用途或名称未命中' : '用途未核实'}); continue;
          }
          let best:RecordingMatch|undefined;
          try {
            let startMs=0;
            for (;;) {
              check();
              const response=await invoke({kind:'media-preview',relativePath,sourceVersion:row.version!,verifyAudio:true,
                auditionRange:{startMs,endMs:startMs+20000}});
              check();
              if (response?.kind!=='media-preview' || !response.audioBase64 || !response.audioSourceVersion ||
                !response.previewRange || response.previewRange.startMs!==startMs ||
                (row.checkedMs > 0 && row.version !== response.audioSourceVersion)) throw Error();
              const pcm=readAuditionPcm(Uint8Array.from(atob(response.audioBase64),ch=>ch.charCodeAt(0)));
              if (!pcm || response.previewRange.endMs <= row.checkedMs) throw Error();
              const match=findAudioWindow(pcm,startMs,request.trait,reference);
              if (match && (!best || match.distance < best.distance || (match.sourceMs===best.sourceMs &&
                match.range.endMs-match.range.startMs > best.range.endMs-best.range.startMs))) best=match;
              row.checkedMs=response.previewRange.endMs;
              row.version=response.audioSourceVersion;
              row.durationMs=response.durationMs;
              if (!row.durationMs) {row.reason='余段时长未知';break;}
              if (row.checkedMs>=row.durationMs) break;
              startMs=row.checkedMs-Math.min(overlap,Math.floor((row.checkedMs-startMs)/2));
            }
            if (!best) row.reason ??= '未检测到明显声音';
            report(row,best);
          } catch { check();report({...row,reason:'余段不可读或版本已变'}); }
        }
      }
      if (page.next===null) break;
      if (page.next<=offset) {complete=false;break;}
      offset=page.next;
    }
  }
  check();
  matches.sort((a,b)=>a.source.kind===b.source.kind?a.distance-b.distance:a.source.kind==='project'?-1:1);
  return { checked,matches,skipped,complete: complete && !skipped && checked.every(r=>!r.reason || ['用途或名称未命中','未检测到明显声音'].includes(r.reason)) };
}
