import { AuthoredReviewIssueLabels, type RehearsalAuditReport } from '../../shared/rehearsal-observation-audit';
import { open } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import type { ExportObservationRegion } from '../../shared/desktop-frame-observation';

type Alignment = ReturnType<typeof import('../../domain/services/FootContactAlignment').alignFootContacts>;
type Point = { x: number; y: number };

/** Preserve scale and the previous framing until a shoe leaves it. Missing or
 * unframeable targets fall back to the unmodified composed frame. */
export function continuousFootRegions(output: { width: number; height: number },
  box: { width: number; height: number }, pointsByFrame: readonly (readonly Point[] | undefined)[],
): (ExportObservationRegion | null)[] {
  let previous: ExportObservationRegion | null = null;
  const { width, height } = box;
  return pointsByFrame.map(points => {
    if (!points?.length || width > output.width || height > output.height ||
        points.some(p => p.x < 0 || p.y < 0 || p.x >= output.width || p.y >= output.height)) return null;
    const left = Math.min(...points.map(p => p.x)), right = Math.max(...points.map(p => p.x));
    const top = Math.min(...points.map(p => p.y)), bottom = Math.max(...points.map(p => p.y));
    const xMin = Math.max(0, Math.floor(right - width) + 1), xMax = Math.min(output.width - width, Math.floor(left));
    const yMin = Math.max(0, Math.floor(bottom - height) + 1), yMax = Math.min(output.height - height, Math.floor(top));
    if (xMin > xMax || yMin > yMax) return null;
    const x = Math.max(xMin, Math.min(xMax, previous?.x ?? Math.round((left + right - width) / 2)));
    const y = Math.max(yMin, Math.min(yMax, previous?.y ?? Math.round((top + bottom - height) / 2)));
    previous = { x, y, width, height };
    return previous;
  });
}


type Frame = {
  frameIndex: number; path: string | null; region: ExportObservationRegion | null;
};

type ReferenceFrame = { frameIndex: number; sourceTimeMs: number; deltaMs: number; path: string };
type ReferenceLane = { real: readonly (ReferenceFrame | null)[]; aligned: readonly (ReferenceFrame | null)[];
  region?: { x: number; y: number; width: number; height: number } };

type ComparisonCandidates = readonly { label: string; follow?: boolean; frames: readonly Frame[]; audioPath?: string | null; audioError?: string; alignment?: Alignment; audit?: RehearsalAuditReport }[];

/** Correlation only: these frozen Main observations have a different time
 * origin from the local player's actual measurements. Never add the clocks. */
export type PlaybackObservationDiagnostic = {
  jobId: string;
  targetFrame?: number;
  main: { targetReadableMs?: number; openingPicturesReadableMs?: number; openingSoundReadyMs?: number;
    firstPlayableMs?: number; fullReadyMs?: number };
  fallback?: string;
  lanes: readonly { candidateId: string; sound?: 'scheduled' | 'silent'; onsetOffsetMs?: number; tailEndOffsetMs?: number }[];
};

export async function writeContinuousComparison(directory: string, fps: number,
  candidates: ComparisonCandidates,
  register: (file: string, identity: BigIntStats) => void,
  retryId?: string,
  reference?: ReferenceLane,
  prefix?: { endFrame: number; muted?: true; targetLocal?: true },
  initialFrame?: number,
  diagnostic?: PlaybackObservationDiagnostic,
): Promise<string> {
  const file = path.join(directory, retryId ? 'continuous-comparison-' + retryId + '.html' : 'continuous-comparison.html');
  const handle = await open(file, 'wx');
  try {
    await handle.writeFile(comparisonHtml(directory, fps, candidates, reference, prefix, initialFrame, diagnostic));
  } finally {
    try { register(file, await handle.stat({ bigint: true })); }
    finally { await handle.close(); }
  }
  return file;
}

export function relativePlaybackSource(directory: string, file: string): string {
  return path.relative(directory, file).split(path.sep).map(encodeURIComponent).join('/');
}

export function comparisonHtml(directory: string, fps: number, candidates: ComparisonCandidates,
  reference?: ReferenceLane, prefix?: { endFrame: number; muted?: true; targetLocal?: true }, initialFrame?: number,
  diagnostic?: PlaybackObservationDiagnostic,
): string {
  const relative = (file: string | null | undefined) =>
    file ? relativePlaybackSource(directory, file) : null;
  const data = JSON.stringify(candidates.map(candidate => ({
    follow: candidate.follow ?? candidate.frames.some(frame => !!frame.region),
    label: candidate.label, alignment: candidate.alignment, audioSrc: relative(candidate.audioPath), audioError: candidate.audioError, audit: candidate.audit,
    frames: candidate.frames.map(frame => ({
      frameIndex: frame.frameIndex,
      src: relative(frame.path),
      region: frame.region,
    })),
  }))).replaceAll('<', '\\u003c');
  const referenceData = JSON.stringify(reference ? { region: reference.region,
    real: reference.real.map(frame => frame && { ...frame, path: undefined, src: relative(frame.path) }),
    aligned: reference.aligned.map(frame => frame && { ...frame, path: undefined, src: relative(frame.path) }),
  } : null).replaceAll('<', '\\u003c');
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src file:; media-src file:"><title>连续排练对照</title>
<style>
body{color:#eee;background:#171920;font:16px system-ui;margin:16px}header{display:flex;gap:.75rem;flex-wrap:wrap;align-items:center}
#lanes{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))}section{min-width:0}canvas{max-width:100%;height:auto;background:#101115;display:block;margin-block:8px}canvas[hidden]{display:none}
button,select,input{font:inherit}h1,h2{font-size:1em}
</style><h1>连续排练对照</h1>
${prefix ? '<p role="status" id="opening-range">可先看 F' + candidates[0]!.frames[0]!.frameIndex + '–F' +
      candidates[0]!.frames.at(-1)!.frameIndex + (prefix.targetLocal ? '（目标附近，独立局部回看）' : '') + '；完整范围至 F' + prefix.endFrame + '，生成后从排练面板打开。</p>' : ''}
${prefix?.muted ? '<p role="status">开头同期声已失效，当前为静音预览。</p>' : ''}
<header><button id="play" type="button">播放</button><button id="play-opening" type="button" hidden>先播开头</button><button id="prev" type="button" aria-label="上一帧">−1</button>
<button id="next" type="button" aria-label="下一帧">+1</button>
<label id="clock-mode" hidden>时钟 <select id="view-clock"><option value="real">真实时间</option><option value="aligned">落脚对齐</option></select></label>
<label>播放方向 <select id="direction"><option value="forward">正放</option><option value="reverse">倒放</option><option value="bounce">往返</option></select></label>
<label>速度 <select id="speed"><option value="1">原速</option><option value=".5">半速</option><option value=".25">四分之一</option><option value="custom">自定</option></select></label>
<label id="custom-speed-control" hidden>倍速 <input id="custom-speed" type="number" min="0.25" max="2" step="any" value="1"></label>
<label><input type="checkbox" id="loop">循环</label><span id="loop-range" hidden>
<button id="mark-loop-start" type="button">设起点</button><button id="mark-loop-end" type="button">设终点</button>
<button id="clear-loop-range" type="button">全段</button> <output id="loop-frames" aria-label="循环范围"></output></span>
<label>同期声 <select id="listen"></select></label><span id="audio-status" role="status"></span><audio id="audio" preload="metadata"></audio>
<label>位置 <input id="seek" type="range" min="0" value="0"></label><output id="frame"></output>
<label><input type="checkbox" id="full">只看原景</label>
<label id="overlay-control" hidden>画面对照 <select id="overlay"><option value="">关闭</option></select></label>
<label id="comparison-mode-control" hidden>对照方式 <select id="comparison-mode"><option value="overlay">同帧叠加</option>
<option value="ghost">上一帧残影</option><option value="difference">同帧视觉差异</option></select></label></header>
<details id="playback-metrics"><summary id="playback-review-state">回放统计</summary><output id="playback-metrics-body"></output></details>
<section id="overlay-pane" hidden aria-label="画面对照"><canvas id="overlay-picture" aria-label="首版与选中版叠加原景" hidden></canvas><p id="overlay-status" role="status" hidden></p></section>
<main id="lanes"></main>
<script>
const candidates=${data}, fps=${fps}, reference=${referenceData}, authoredLabels=${JSON.stringify(AuthoredReviewIssueLabels)};
const observationDiagnostic=${JSON.stringify(diagnostic ?? null).replaceAll('<', '\\u003c')};
const targetLocal=${Boolean(prefix?.targetLocal)};
let targetInvalid=targetLocal&&typeof globalThis.rehearsalPlayback?.onTail!=='function';
const byId=id=>document.getElementById(id);
const lanes=byId('lanes'), play=byId('play'), seek=byId('seek'), full=byId('full');
const audio=byId('audio'), listen=byId('listen'), audioStatus=byId('audio-status'), viewClock=byId('view-clock');
const overlay=byId('overlay'), overlayPane=byId('overlay-pane'), overlayPicture=byId('overlay-picture'), overlayStatus=byId('overlay-status');
const loop=byId('loop'), loopRange=byId('loop-range'), loopFrames=byId('loop-frames');
const direction=byId('direction'), speed=byId('speed'), customSpeed=byId('custom-speed');
const comparisonMode=byId('comparison-mode'), comparisonModeControl=byId('comparison-mode-control');
let customRate=1, travel=1, scanOrigin=0, scanSteps=0, differenceLayer;
const firstFrame=()=>loop.checked?loopStart:0;
const playRate=()=>speed.value==='custom'?customRate:Number(speed.value);
byId('overlay-control').hidden=candidates.length<2;
byId('clock-mode').hidden=!candidates.some(candidate=>candidate.alignment?.alignedFrames.some(Boolean));
const alignedView=()=>viewClock.value==='aligned';
if(reference?.aligned.some(Boolean))byId('clock-mode').hidden=false;
const create=tag=>document.createElement(tag);
for(const [i,candidate] of candidates.entries()){
  const option=create('option');option.textContent=candidate.label;option.value=String(i);listen.append(option);
  if(i>0){const pair=create('option');pair.textContent=candidates[0].label+' / '+candidate.label;pair.value=String(i);overlay.append(pair);}
}
const silentOption=create('option');silentOption.value='mute';silentOption.textContent='静音';listen.append(silentOption);
const referenceSection=reference?create('section'):null, referenceCanvas=reference?create('canvas'):null;
const referenceStatus=reference?create('p'):null, referenceImage=reference?new Image():null;
if(referenceSection){
  const title=create('h2');title.textContent='参考原片';referenceCanvas.setAttribute('aria-label','参考原帧');
  referenceSection.append(title,referenceCanvas,referenceStatus);lanes.append(referenceSection);
}
const imagePool=new Map(), activeSrcs=new Set(), boundarySrcs=new Set();
const WARM_AHEAD=12, KEEP_BEHIND=1, PAUSED_RADIUS=2, REPEAT_RETAIN_CAP=64, IDLE_PREWARM_CAP=96, OPENING_PREDECODE=12, OPENING_PREDECODE_TIMEOUT_MS=1500;
let inflightDecodes=0, decodeQueue=[], openingWaiter=null, idleTimer=null, idlePrewarmActive=null, idlePaused=false;
const idlePrewarmed=new Set();
function canIdlePrewarm(){return imagePool.size>0&&imagePool.size<=IDLE_PREWARM_CAP&&!alignedView();}
function pauseIdlePrewarm(){
  if(idleTimer!==null&&typeof clearTimeout==='function'){clearTimeout(idleTimer);idleTimer=null;}
  idlePrewarmActive=null;
}
function clearIdlePrewarm(){
  pauseIdlePrewarm();
  idlePrewarmed.clear();
}
function notifyOpeningWaiter(){if(openingWaiter)openingWaiter();}
function rowAtPosition(column,position){
  const mapped=alignedView()?column.alignment?.alignedFrames[position]:null;
  return mapped?column.frames.find(row=>row.frameIndex===mapped.frameIndex):column.frames[position];
}
function onSharedImageReady(src){
  if(!byId('frame'))return;
  if(targetLocal&&playing&&imagePool.get(src)?.failed){failTargetPlayback();return;}
  if(!playing||alignedView()||overlay.value||columns.some(col=>rowAtPosition(col,index)?.src===src))render();
}
function bindSharedImageHandlers(entry){
  const image=entry.image, gen=entry.gen;
  const finishIdleWait=loaded=>{
    if(idlePrewarmActive!==entry)return;
    idlePrewarmActive=null;
    if(playing||idlePaused)return;
    if(loaded)pumpIdlePrewarm();
    else scheduleIdlePrewarm();
  };
  image.onload=()=>{
    if(entry.gen!==gen)return;
    if(!image.naturalWidth||!image.naturalHeight){
      entry.failed=true;entry.warming=false;idlePrewarmed.delete(entry.src);
      finishIdleWait(false);notifyOpeningWaiter();onSharedImageReady(entry.src);return;
    }
    if(typeof image.decode!=='function'){
      entry.decoded=true;entry.decodeEvidence='loaded-only';entry.warming=false;
      if(idlePrewarmActive===entry)idlePrewarmed.add(entry.src);
      finishIdleWait(true);notifyOpeningWaiter();
    }else if(playing&&!entry.decoded&&!entry.warming&&!entry.failed&&!decodeQueue.includes(entry)){
      const isCurrent=columns.some(col=>rowAtPosition(col,index)?.entry===entry);
      if(isCurrent)decodeQueue.unshift(entry);else decodeQueue.push(entry);
      pumpDecodeQueue();
    }else if(!playing){
      finishIdleWait(true);
    }
    onSharedImageReady(entry.src);
  };
  image.onerror=()=>{
    if(entry.gen!==gen)return;
    entry.failed=true;entry.decoded=false;entry.warming=false;idlePrewarmed.delete(entry.src);
    finishIdleWait(false);notifyOpeningWaiter();onSharedImageReady(entry.src);
  };
}
function getSharedImage(src){
  if(!src)return null;
  let entry=imagePool.get(src);
  if(!entry){
    entry={src,image:new Image(),gen:0,decoded:false,warming:false,failed:false};
    bindSharedImageHandlers(entry);
    imagePool.set(src,entry);
  }
  return entry;
}
// Two different PNGs can otherwise be decoded again at paint time. Keep
// only differing pairs, capped at one 720p look-ahead per side (including
// in-flight requests). A bitmap is optional and never gates sound or play.
const pairPixelBudget=2*(WARM_AHEAD+1)*1280*720;
let pairPixels=0;
function dropPairBitmap(entry){
  if(!entry.bitmap)return;
  pairPixels-=entry.bitmap.width*entry.bitmap.height;
  entry.bitmap.close();
  entry.bitmap=null;
}
async function keepPairBitmap(entry){
  if(!entry.paired||entry.bitmap||typeof createImageBitmap!=='function')return;
  const {gen,image}=entry;
  const w=image.naturalWidth,h=image.naturalHeight,pixels=w*h;
  if(!pixels||pixels>pairPixelBudget-pairPixels)return;
  pairPixels+=pixels;
  try{
    const bitmap=await createImageBitmap(image);
    if(entry.gen===gen&&entry.image===image&&bitmap.width===w&&bitmap.height===h){
      entry.bitmap=bitmap;
      return;
    }
    bitmap.close();
  }catch{ /* Continue to draw the original image. */ }
  pairPixels-=pixels;
}
function markDifferingPairs(from,to){
  for(let i=from;i<to;i++){
    const first=columns[0].frames[i]?.entry;
    if(!first)continue;
    for(let lane=1;lane<columns.length;lane++){
      const other=columns[lane].frames[i]?.entry;
      if(other&&other!==first)first.paired=other.paired=true;
    }
  }
}
function adoptSharedImage(src,image){
  if(!src)return null;
  let entry=imagePool.get(src);
  if(entry&&entry.image.complete&&entry.image.naturalWidth>0){
    image.onload=image.onerror=null;
    image.removeAttribute('src');
    return entry;
  }
  if(!entry){
    entry={src,image,gen:1,decoded:false,warming:false,failed:false};
    imagePool.set(src,entry);
  }else{
    dropPairBitmap(entry);
    entry.image.onload=entry.image.onerror=null;
    entry.image.removeAttribute('src');
    entry.image=image;
    entry.gen++;
    entry.decoded=false;entry.decodeEvidence=null;entry.warming=false;entry.failed=false;
  }
  bindSharedImageHandlers(entry);
  if(typeof image.decode!=='function'&&image.complete&&image.naturalWidth>0){entry.decoded=true;entry.decodeEvidence='loaded-only';}
  return entry;
}
// Playback and idle pre-warm share the same bounded queue. A stalled
// decode releases its slot on timeout or seek and ignores late callbacks.
function startEntryDecode(entry,forIdle){
  const gen=entry.gen;
  entry.warming=true;
  inflightDecodes++;metrics.decodeStarts++;
  let promise;
  try{
    promise=entry.image.decode();
  }catch{
    inflightDecodes--;
    entry.warming=false;
    entry.failed=true;
    idlePrewarmed.delete(entry.src);
    notifyOpeningWaiter();
    return false;
  }
  let settled=false;
  const finish=ok=>{
    if(settled)return;
    settled=true;
    entry.cancelDecode=null;
    clearTimeout(timeout);
    inflightDecodes--;
    if(entry.gen===gen){
      entry.warming=false;
      if(!ok||(entry.image.complete&&!entry.image.naturalWidth)){
        entry.failed=true;
        idlePrewarmed.delete(entry.src);
      }else if(entry.image.complete){
        entry.decoded=true;entry.decodeEvidence='explicit-decode';metrics.decodeCompletions++;
        void keepPairBitmap(entry);
        if(forIdle&&!idlePaused)idlePrewarmed.add(entry.src);
        onSharedImageReady(entry.src);
      }
      notifyOpeningWaiter();renderMetrics();
    }
    // A released frame belongs to the old window. updateWindow pumps the new queue.
    if(entry.gen!==gen)return;
    if(playing)pumpDecodeQueue();
    else if(!idlePaused)scheduleIdlePrewarm();
  };
  const timeout=setTimeout(()=>finish(false),OPENING_PREDECODE_TIMEOUT_MS);
  entry.cancelDecode=()=>finish(false);
  promise.then(()=>finish(true),()=>finish(false));
  return true;
}
function pumpDecodeQueue(){
  if(!playing){decodeQueue.length=0;return;}
  // Decode a distinct pair together. While both lanes show the same
  // picture, avoid competing with it for the sake of a later difference.
  const first=columns.length===2&&rowAtPosition(columns[0],index)?.entry;
  const second=first&&rowAtPosition(columns[1],index)?.entry;
  const slots=second&&second!==first?2:1;
  while(inflightDecodes<slots&&decodeQueue.length>0){
    const entry=decodeQueue.shift();
    if(!entry||entry.decoded||entry.warming||entry.failed||!activeSrcs.has(entry.src))continue;
    if(!entry.image.hasAttribute('src')){entry.gen++;bindSharedImageHandlers(entry);entry.image.src=entry.src;}
    if(typeof entry.image.decode!=='function'){
      if(entry.image.complete&&entry.image.naturalWidth>0){entry.decoded=true;entry.decodeEvidence='loaded-only';}
      notifyOpeningWaiter();
      continue;
    }
    startEntryDecode(entry,false);
  }
}
function nextIdleEntry(){
  for(let p=0;p<length;p++){
    for(const col of columns){
      const entry=col.frames[p]?.entry;
      if(entry&&!entry.decoded&&!entry.warming&&!entry.failed)return entry;
    }
  }
  return null;
}
function scheduleIdlePrewarm(){
  if(typeof setTimeout!=='function'||idlePaused||idleTimer!==null||playing||!byId('frame')||!canIdlePrewarm())return;
  idleTimer=setTimeout(()=>{idleTimer=null;pumpIdlePrewarm();},0);
}
// Warm short comparisons (<= IDLE_PREWARM_CAP unique images) serially while idle
// without blocking initial mount or delaying Play when clicked immediately.
function pumpIdlePrewarm(){
  if(idlePaused||playing||!byId('frame')||!canIdlePrewarm()||inflightDecodes>=1||idlePrewarmActive)return;
  const entry=nextIdleEntry();
  if(!entry)return;
  if(!entry.image.hasAttribute('src')){
    idlePrewarmActive=entry;
    entry.gen++;bindSharedImageHandlers(entry);entry.image.src=entry.src;
    if(!entry.image.complete)return;
    idlePrewarmActive=null;
  }else if(!entry.image.complete){
    idlePrewarmActive=entry;
    return;
  }
  if(!entry.image.naturalWidth||!entry.image.naturalHeight){entry.failed=true;idlePrewarmed.delete(entry.src);scheduleIdlePrewarm();return;}
  if(typeof entry.image.decode!=='function'){entry.decoded=true;entry.decodeEvidence='loaded-only';idlePrewarmed.add(entry.src);scheduleIdlePrewarm();return;}
  idlePrewarmed.add(entry.src);
  if(!startEntryDecode(entry,true))scheduleIdlePrewarm();
}
function retainRepeatingSrcs(colPositions,backwards){
  if(!playing||alignedView())return;
  const step=backwards?-1:1;
  const maxFrames=Math.max(0,...columns.map(col=>col.frames.length));
  let retained=0;
  // Walk by distance across all lanes so column 0 cannot starve column 1 of slots.
  for(let off=WARM_AHEAD+1;off<maxFrames;off++){
    for(const [c,column] of columns.entries()){
      const cur=colPositions[c];
      if(cur<0)continue;
      const minP=loop.checked?loopStart:0;
      const maxP=loop.checked?Math.min(column.frames.length-1,loopEnd):column.frames.length-1;
      const p=cur+off*step;
      if(p<minP||p>maxP)continue;
      const src=column.frames[p]?.entry?.src;
      if(!src||activeSrcs.has(src))continue;
      const entry=imagePool.get(src);
      if(entry?.decoded&&entry.image.hasAttribute('src')){
        activeSrcs.add(src);
        if(++retained>=REPEAT_RETAIN_CAP)return;
      }
    }
  }
}
function predecodeOpeningPromise(epoch){
  const targets=[], seen=new Set();
  const upper=targetLocal?length-1:loop.checked?Math.min(length-1,loopEnd):length-1;
  for(let off=0;off<(targetLocal?length:OPENING_PREDECODE);off++){
    const pos=(targetLocal?0:index)+off;
    if(pos>upper)break;
    for(const col of columns){
      const entry=rowAtPosition(col,pos)?.entry;
      if(targetLocal&&!entry)return Promise.resolve(false);
      if(entry&&(targetLocal||!entry.decoded&&!entry.failed&&typeof entry.image.decode==='function')&&!seen.has(entry.src)){
        seen.add(entry.src);
        targets.push(entry);
      }
    }
  }
  if(!targets.length)return null;
  return new Promise(resolve=>{
    let settled=false;
    const finish=ready=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      if(openingWaiter===check)openingWaiter=null;
      resolve(ready);
    };
    const check=()=>{
      if(epoch!==audioEpoch||!playing||targetInvalid){finish(false);return;}
      if(targetLocal&&targets.some(e=>e.failed)){finish(false);return;}
      if(targets.every(e=>e.decoded||e.failed))finish(true);
    };
    const timer=setTimeout(()=>finish(!targetLocal),OPENING_PREDECODE_TIMEOUT_MS);
    openingWaiter=check;
    check();
  });
}
function releaseSharedImage(entry){
  dropPairBitmap(entry);
  if(!entry.image.hasAttribute('src'))return;
  entry.gen++;
  entry.cancelDecode?.();
  entry.image.removeAttribute('src');
  entry.decoded=false;entry.decodeEvidence=null;entry.warming=false;entry.failed=false;
}
// A later occurrence can replace a released Image in the shared entry.
// Existing rows must draw the current image when revisited, too.
function sharedRow(row,entry){
  return {...row,entry,get image(){return entry?.image??null;}};
}
const columns=candidates.map(candidate=>{
  const section=create('section'), title=create('h2'), overall=create('canvas'), foot=create('canvas'), status=create('p');
  title.textContent=candidate.label; overall.setAttribute('aria-label','原景'); foot.setAttribute('aria-label','跟拍区域');
  section.append(title,overall,foot,status); lanes.append(section);
  if(candidate.audit){
    const audit=create('details'), heading=create('summary');
    heading.textContent='审片疑点 · 成像与听感仍需人工核对';audit.append(heading);
    const labels={'off-canvas':'锚点出画','invisible-layer':'图层不可见','missing-asset':'未求出素材','parent-fallback':'装配回退','layer-overlap':'锚点接近','support-drift':'固定支撑点位移','loop-seam':'循环端点骨点偏差','contact-sound-clock':'接触声时序偏移'};
    for(const item of candidate.audit.findings){
      for(const run of item.observedRuns??[{startFrame:item.frame,endFrame:item.frame}]){
        const line=create('p'), button=create('button'), selected=run.peak?.frame??run.startFrame;
        const target=candidate.frames.findIndex(frame=>frame.frameIndex===selected&&frame.src);
        button.type='button';button.disabled=target<0;button.textContent='F'+run.startFrame+(run.endFrame===run.startFrame?'':'–F'+run.endFrame)+' · '+labels[item.code]+(run.peak?' · 峰值 F'+selected:'');
        button.onclick=()=>{viewClock.value='real';move(target);syncAudio();};
        line.append(button);audit.append(line);
      }
    }
    const picture=candidate.audit.pictureEvidence;
    if(picture){
      const status=create('p'), frameRanges=rows=>rows.map(row=>'F'+row.startFrame+(row.endFrame===row.startFrame?'':'–F'+row.endFrame)).join('、');
      status.textContent='像素证据（非自动穿帮）：'+(frameRanges(picture.compared)||'无')+'；未查：'+(frameRanges(picture.unexamined)||'无');
      audit.append(status);
      for(const change of picture.changes){
        const n=candidate.frames.findIndex(frame=>frame.frameIndex===change.frame&&frame.src), button=create('button');
        button.type='button';button.disabled=n<0;
        button.textContent='F'+change.frame+' · 像素差 '+change.changedPixels;
        button.onclick=()=>{viewClock.value='real';move(n);syncAudio();};audit.append(button);
      }
    }
    for(const note of candidate.audit.authoredNotes){
      const line=create('p'), button=create('button'), description=create('span');
      const target=candidate.frames.findIndex(frame=>frame.frameIndex===note.frame&&frame.src);
      button.type='button';button.disabled=target<0;button.textContent='人工 · F'+note.frame+' · '+authoredLabels[note.category];
      button.onclick=()=>{viewClock.value='real';move(target);syncAudio();};
      description.textContent=' '+note.text+(note.possibleCause?' · 人工推测：'+note.possibleCause:'')+
        (note.sourceStatus==='unavailable'?' · 未核到源位置':'');line.append(button,description);audit.append(line);
    }
    section.append(audit);
  }
  return {label:candidate.label,overall,foot,ctx:overall.getContext('2d'),footCtx:foot.getContext('2d'),drawnKey:null,status,follow:candidate.follow,alignment:candidate.alignment,frames:candidate.frames.map(row=>{
    const entry=getSharedImage(row.src);
    return sharedRow(row,entry);
  })};
});
let length=columns[0]?.frames.length??0;
markDifferingPairs(0,length);
const opening=byId('opening-range'), openingLength=length;
let awaitingTail=!!opening&&!targetLocal&&typeof globalThis.rehearsalPlayback?.onTail==='function';
const playOpening=byId('play-opening');
let queuedFullPlay=false;
function updatePlayControls(){
  const canQueue=awaitingTail&&!loop.checked&&direction.value==='forward';
  playOpening.hidden=targetInvalid||!canQueue||playing;
  playOpening.disabled=targetInvalid;
  play.textContent=playing?'暂停':queuedFullPlay?'取消等待':canQueue?'整段连播':'播放';
  play.disabled=targetInvalid;
}
function cancelQueuedPlay(){
  if(!queuedFullPlay)return;
  queuedFullPlay=false;
  audioStatus.textContent='';
  updatePlayControls();
}
let heldAtFrontier=false, tailAudio, audioBase=candidates, audioFrontier=length, audioReadyLength=length, playedOnce=false, pendingReplay=false;
let warmReplayRequestedAt=null,warmReplayStartMs=null;
function createLaneRun(){return {displayed:new Set(),undecoded:new Set(),skipped:new Set(),audioAdvancedMs:null,beatCrossed:null,tailCrossed:null,jointReady:null,playAcknowledgedMs:null};}
function createRun(number){return {number,started:false,selection:listen.value,direction:direction.value,rate:playRate(),aligned:alignedView(),lanes:columns.map(createLaneRun),allDisplayed:new Set(),failed:false};}
let run=createRun(0), lastRun=null;
let firstJointReadyOrigin=null,firstMediaPlayOrigin=null;
let stallCount=0, stallTotalMs=0, stallStartedAt=null;
const metrics={firstFrameDisplayedMs:null,firstAudibleStartMs:null,firstJointReadyMs:null,firstJointReadyFrame:null,canvasDrawSubmissions:0,decodeStarts:0,decodeCompletions:0,fullReadyAtMs:(awaitingTail||opening)?null:0,replayStartedMs:null,maxAudioDriftMs:0};
const metricsEl=byId('playback-metrics'), metricsBody=byId('playback-metrics-body');
const targetDrawMs=columns.map(()=>null);
let targetPairDrawMs=null, audioTraversal;
if(observationDiagnostic)metricsBody.dataset.observationJob=observationDiagnostic.jobId;
// Native media currentTime brackets a scheduled anchor; neither a timestamp
// nor a resolved play promise proves the decoded source reached the listener.
function sampleAudioClock(now,epoch,naturalEnd=false){
  const laneIndex=Number(listen.value), lane=observationDiagnostic?.lanes[laneIndex], laneRun=run.lanes[laneIndex];
  const valid=observationDiagnostic&&lane?.sound==='scheduled'&&laneRun&&playing&&epoch===audioEpoch&&
    direction.value==='forward'&&!alignedView()&&playRate()===1&&(!audio.paused&&!audio.ended||
      naturalEnd&&audio.ended&&Number.isFinite(audio.duration)&&audio.currentTime>=audio.duration-0.001)&&!audio.seeking&&!audio.error&&
    audio.hasAttribute('src')&&audio.getAttribute('src')===selectedSound(index)?.audioSrc;
  if(!valid){audioTraversal=undefined;return;}
  const ms=audio.currentTime*1000, previous=audioTraversal;
  audioTraversal={epoch,laneIndex,ms};
  if(!Number.isFinite(ms)||!previous||previous.epoch!==epoch||previous.laneIndex!==laneIndex||ms<=previous.ms)return;
  laneRun.audioAdvancedMs??=now;
  const crossed=point=>Number.isFinite(point)&&previous.ms<=point&&ms>=point?{atMs:now,fromMs:previous.ms,toMs:ms}:null;
  laneRun.beatCrossed??=crossed(lane.onsetOffsetMs);
  laneRun.tailCrossed??=crossed(lane.tailEndOffsetMs);
}
audio.addEventListener('seeking',()=>{audioTraversal=undefined;});
function candidateOrigin(){
  const laneIndex=Number(listen.value);
  return {runNumber:run.number,candidateId:observationDiagnostic?.lanes[laneIndex]?.candidateId??null,
    laneIndex:Number.isInteger(laneIndex)?laneIndex:null,phase:run.started&&playing?'playback':'preparation'};
}
function laneDiagnostic(lane,i){
  return {candidateId:observationDiagnostic?.lanes[i]?.candidateId,
    displayedCount:lane.displayed.size,undecodedCount:lane.undecoded.size,skippedCount:lane.skipped.size,
    audioAdvancedMs:lane.audioAdvancedMs,beatCrossed:lane.beatCrossed,tailCrossed:lane.tailCrossed,
    jointReady:lane.jointReady,playAcknowledgedMs:lane.playAcknowledgedMs};
}
function beginRun(reason='replay'){
  if(run.number>0&&(observationDiagnostic?run.started:!run.failed)){
    const primary=run.lanes[0];
    lastRun={
      number:run.number,selection:run.selection,direction:run.direction,rate:run.rate,aligned:run.aligned,endReason:reason,failed:run.failed,
      displayed:primary?.displayed.size??0,
      undecoded:primary?.undecoded.size??0,
      skipped:primary?.skipped.size??0,
      allDisplayed:run.allDisplayed.size,
      lanes:run.lanes.map(laneDiagnostic),
    };
  }
  run=createRun(run.number+1);
  run.started=playing;
  audioTraversal=undefined;
}
function interruptRun(reason){
  if(observationDiagnostic){
    beginRun(reason);
    run.started=false;
  }
}
function changeRun(reason){
  if(observationDiagnostic||playing)beginRun(reason);
}
function markSkippedPosition(position){
  for(const [i,column] of columns.entries()){
    const lane=run.lanes[i];
    const id=rowAtPosition(column,position)?.frameIndex;
    if(id===undefined||!lane||lane.displayed.has(id)||lane.undecoded.has(id))continue;
    lane.skipped.add(id);
  }
}
function markSkippedRange(fromExclusive,toExclusive){
  for(let position=fromExclusive+1;position<toExclusive;position++)markSkippedPosition(position);
}
function beginStall(){
  if(stallStartedAt!==null)return;
  stallCount++;stallStartedAt=performance.now();
  renderMetrics();
}
function finishStall(){
  if(stallStartedAt===null)return;
  stallTotalMs+=Math.max(0,performance.now()-stallStartedAt);
  stallStartedAt=null;
}
function rowDrawKey(row){
  const region=row.region;
  return row.frameIndex+':'+row.src+':'+(row.entry?.gen??0)+':'+(full.checked?'1':'0')+':'+(region?region.x+','+region.y+','+region.width+','+region.height:'');
}
// Client evidence is deliberately local to this generated comparison. An
// image load, successful canvas call, or audio.play() never proves physical
// display or sound reaching a listener. Require same-generation explicit
// decodes for every lane of the bounded forward opening and a real
// TimeRanges buffer covering that same window before claiming joint-ready.
function clientReadiness(){
  const visibility=document.visibilityState==='visible'?'visible-document':'background-or-hidden';
  if(pendingSeek!==null)return {visibility,state:'seek-pending',frame:null,decoded:0,expected:0,drawSubmitted:0};
  const frame=columns[0]?.frames[index]?.frameIndex;
  const upper=targetLocal?length-1:Math.min(length-1,loop.checked?loopEnd:length-1,index+OPENING_PREDECODE-1);
  const expected=columns.length*Math.max(0,upper-index+1);
  let decoded=0,drawSubmitted=0;
  const decodedSources=new Set();
  for(const col of columns){
    const current=rowAtPosition(col,index);
    if(current?.src&&col.drawnKey===rowDrawKey(current)&&!col.overall.hidden)drawSubmitted++;
    for(let offset=index;offset<=upper;offset++){
      const row=rowAtPosition(col,offset), entry=row?.entry;
      if(row?.frameIndex===columns[0]?.frames[offset]?.frameIndex&&entry?.decoded&&entry.decodeEvidence==='explicit-decode'&&
          entry.image===row.image&&entry.image.complete&&entry.image.naturalWidth>0&&entry.image.hasAttribute('src')){
        decoded++;decodedSources.add(entry.src);
      }
    }
  }
  const selected=selectedSound(index), src=selected?.audioSrc;
  let state='images-pending', bufferedMs=0;
  if(expected>0&&decoded===expected&&drawSubmitted===columns.length){
    state=direction.value!=='forward'||alignedView()||listen.value==='mute'?'picture-only':'audio-pending';
    if(state==='audio-pending'&&!src)state=selected?.audioError?'audio-unavailable':'picture-only';
    if(state==='audio-pending'&&audio.getAttribute('src')===src&&!audio.error&&!audio.seeking&&audio.readyState>=3){
      const begin=index/fps, wantedEnd=(upper+1)/fps;
      const duration=Number.isFinite(audio.duration)?audio.duration:Infinity;
      const end=upper===length-1&&duration>=wantedEnd-1/fps?Math.min(wantedEnd,duration):wantedEnd;
      const ranges=audio.buffered;
      for(let i=0;i<(ranges?.length??0);i++){
        const start=ranges.start(i), finish=ranges.end(i);
        if(start<=begin+0.001&&finish>=end-0.001&&end>begin&&Math.abs(audio.currentTime-begin)<=1/fps+0.001){
          bufferedMs=Math.round((finish-begin)*1000);state='joint-ready';break;
        }
      }
    }
  }
  return {visibility,state,frame,decoded,expected,drawSubmitted,bufferedMs,uniqueDecoded:decodedSources.size};
}
function recordClientReadiness(){
  const evidence=clientReadiness();
  if(evidence.state==='joint-ready'){
    const now=performance.now(), lane=run.lanes[Number(listen.value)];
    if(lane)lane.jointReady??={atMs:now,frame:evidence.frame};
    if(metrics.firstJointReadyMs===null){
      metrics.firstJointReadyMs=now;metrics.firstJointReadyFrame=evidence.frame;
      firstJointReadyOrigin=candidateOrigin();
    }
  }
  return evidence;
}
function snapshotMetrics(){
  const laneStats=columns.map((column,i)=>{
    const lane=run.lanes[i];
    const preparedCount=column.frames.filter(row=>row.image?.complete&&row.image.naturalWidth>0).length;
    return {label:column.label,preparedCount,displayedCount:lane?.displayed.size??0,
      undecodedCount:lane?.undecoded.size??0,skippedCount:lane?.skipped.size??0};
  });
  const primary=laneStats[0]??{preparedCount:0,displayedCount:0,undecodedCount:0,skippedCount:0};
  const liveStallMs=stallStartedAt===null?0:Math.max(0,performance.now()-stallStartedAt);
  return {firstFrameDisplayedMs:metrics.firstFrameDisplayedMs,firstAudibleStartMs:metrics.firstAudibleStartMs,
    fullReadyAtMs:metrics.fullReadyAtMs,replayStartedMs:metrics.replayStartedMs,
    preparedCount:primary.preparedCount,displayedCount:primary.displayedCount,
    undecodedCount:primary.undecodedCount,skippedCount:primary.skippedCount,
    bothDisplayedCount:run.allDisplayed.size,lanes:laneStats,lastRun,
    stallCount,stallMs:Math.round(stallTotalMs+liveStallMs),maxAudioDriftMs:metrics.maxAudioDriftMs};
}
// A comparison's evidence is local to this viewer. Do not equate Main's
// prepared files, a resolved play promise or canvas submission with viewing
// or acceptance. Use the existing per-run evidence, not a new playback clock.
function renderReviewState(client){
  if(!observationDiagnostic)return;
  const summary=byId('playback-review-state');
  if(!summary)return;
  let message='回放核对 · 观察已失效，请重新观察 · 本页未记录导演认可';
  if(!targetInvalid){
    const selected=Number(listen.value), label=columns[selected]?.label??'未选声音';
    const frame=observationDiagnostic.targetFrame;
    const target=frame===undefined?'当前画格 '+(client.drawSubmitted===columns.length?'已提交画布':'待提交'):
      '目标 F'+frame+(targetPairDrawMs===null?' 待提交':' 已提交画布');
    const ready=client.state==='joint-ready'?'短窗可播':client.state==='picture-only'?'短窗仅画面':
      client.state==='audio-unavailable'?'短窗同期声不可用':'短窗待核对';
    const matching=entry=>entry&&!entry.failed&&entry.selection===listen.value&&entry.direction==='forward'&&
      entry.rate===1&&!entry.aligned&&direction.value==='forward'&&playRate()===1&&!alignedView();
    const now=matching(run)&&run.started&&run.allDisplayed.size>1?run:null;
    // History deliberately survives unstarted runs. Only an immediate pause
    // may describe the previous run in the live summary.
    const prior=!now&&!run.started&&matching(lastRun)&&run.number===lastRun.number+1&&
      lastRun.endReason==='pause'&&lastRun.allDisplayed>1?lastRun:null;
    const measured=now??prior;
    const lane=measured?.lanes[selected];
    const sound=observationDiagnostic.lanes[selected]?.sound;
    const progress=!lane?'原速播放待证':sound==='scheduled'&&lane.playAcknowledgedMs!==null&&lane.audioAdvancedMs!==null
      ?'原速画声已推进（画布与媒体时钟）':sound==='silent'?'原速画面已推进（计划静音）':'原速画面已推进，声轨前进待证';
    message='回放核对 · '+target+' · '+ready+' · '+label+' · '+progress+(prior?'（上段）':'')+' · 本页未记录导演认可';
  }
  if(summary.textContent!==message)summary.textContent=message;
}
function renderMetrics(){
  const client=recordClientReadiness();
  renderReviewState(client);
  if(!metricsEl?.open||!metricsBody)return;
  const m=snapshotMetrics(), fmt=v=>v===null?'—':Math.round(v)+' ms';
  const prev=m.lastRun?' · 上轮 画布绘制 '+m.lastRun.displayed+' 帧 · 跳 '+m.lastRun.skipped+' 帧'+
    (m.lastRun.undecoded?'/未解 '+m.lastRun.undecoded:'')+
    (m.lanes.length>1?'/同帧共同绘制 '+m.lastRun.allDisplayed:''):'';
  const detail=m.lanes.length>1
    ?' · 未解 '+m.undecodedCount+' 帧 · 同帧共同绘制 '+m.bothDisplayedCount+' 帧 · 各版 '+
      m.lanes.map(l=>l.label+' 已备 '+l.preparedCount+'/'+length+' 画布绘制 '+l.displayedCount+'/未解 '+l.undecodedCount+'/跳 '+l.skippedCount).join(' / ')
    :m.undecodedCount?' · 未解 '+m.undecodedCount+' 帧':'';
  metricsBody.textContent='自打开页：首画布 '+fmt(m.firstFrameDisplayedMs)+' · 首声轨起播 '+fmt(m.firstAudibleStartMs)+' · 尾段备齐 '+fmt(m.fullReadyAtMs)+' · 重播 '+fmt(m.replayStartedMs)+
    (warmReplayStartMs!==null?' · 页内暖重播起播 '+fmt(warmReplayStartMs):'')+
    ' · 已备 '+m.preparedCount+'/'+length+' 帧 · 画布绘制 '+m.displayedCount+' 帧 · 跳 '+m.skippedCount+' 帧'+prev+' · 停顿 '+m.stallCount+' 次/'+m.stallMs+' ms · 最大音画差 '+m.maxAudioDriftMs+' ms'+detail+
    ' · 客户端 '+(client.frame===null?'拖动待定':'F'+client.frame)+' · 明确解码 '+client.decoded+'/'+client.expected+
    '（独立源 '+(client.uniqueDecoded??0)+'） · 当前各版画布提交 '+client.drawSubmitted+'/'+columns.length+
    ' · 原景画布提交次数 '+metrics.canvasDrawSubmissions+' · 实际解码 '+metrics.decodeCompletions+'/'+metrics.decodeStarts+
    ' · '+({'joint-ready':'共同可播（缓冲 '+client.bufferedMs+' ms）','images-pending':'解码未齐','audio-pending':'同期声缓冲未齐',
      'picture-only':'仅画面就绪','audio-unavailable':'同期声不可用','seek-pending':'等待最终拖动'})[client.state]+
    ' · 首次共同可播 '+(metrics.firstJointReadyMs===null?'—':'F'+metrics.firstJointReadyFrame+' '+fmt(metrics.firstJointReadyMs))+
    ' · '+(client.visibility==='visible-document'?'文档可见':'后台或隐藏')+'；非物理显示或听感证明。';
  if(observationDiagnostic){
    // Expose the same evidence as the localized diagnostic, for a reader of
    // this actual page. A Main job.status never fabricates a client receipt.
    metricsBody.dataset.observationClientTiming=JSON.stringify({jobId:observationDiagnostic.jobId,
      basis:'player-page-performance-now',physicalDisplay:'unknown',physicalHearing:'unknown',
      targetFrame:observationDiagnostic.targetFrame,targetPairDrawMs,firstJointReadyMs:metrics.firstJointReadyMs,
      firstJointReadyFrame:metrics.firstJointReadyFrame,firstJointReadyOrigin,
      firstMediaPlayAcknowledgedMs:m.firstAudibleStartMs,firstMediaPlayOrigin,warmReplayStartMs,
      currentRun:{number:run.number,started:run.started,selection:run.selection,direction:run.direction,rate:run.rate,aligned:run.aligned},
      previousRun:lastRun,
      fullReadyAtMs:m.fullReadyAtMs,stallCount:m.stallCount,stallMs:m.stallMs,visibility:client.visibility,
      invalidated:targetInvalid,lanes:run.lanes.map((lane,i)=>({...laneDiagnostic(lane,i),targetDrawMs:targetDrawMs[i]}))});
    const main=observationDiagnostic.main, sampled=point=>point?fmt(point.atMs)+'（媒体 '+Math.round(point.fromMs)+'–'+Math.round(point.toMs)+' ms）':'—';
    const rows=run.lanes.map((lane,i)=>{
      const anchor=observationDiagnostic.lanes[i];
      return columns[i].label+' '+(anchor?.sound==='silent'?'明确静音':anchor?.sound==='scheduled'?'计划响点 '+anchor.onsetOffsetMs+' ms · 媒体前进 '+fmt(lane.audioAdvancedMs)+' · 响点穿越 '+sampled(lane.beatCrossed)+' · 尾音边界穿越 '+sampled(lane.tailCrossed):'响点未知')+
        ' · 目标画布提交 '+fmt(targetDrawMs[i]);
    });
    const originLabel=origin=>origin?(columns[origin.laneIndex]?.label??'未知')+' / 第 '+origin.runNumber+' 段'+(origin.phase==='preparation'?'准备':'播放'):'—';
    const laneTimings=lane=>'准备 '+(lane.jointReady?'F'+lane.jointReady.frame+' '+fmt(lane.jointReady.atMs):'—')+' · 起播确认 '+fmt(lane.playAcknowledgedMs);
    const previous=lastRun?' | 上一测量段 '+lastRun.number+'（'+({'replay':'重播','pause':'暂停中断','seek':'拖动中断','step':'单步中断','loop-range':'循环范围变更','loop':'循环模式变更','candidate':'换版中断','clock':'时钟变更','direction':'方向变更','rate':'倍率变更','audio-failed':'同期声失败','target-invalid':'目标失效'})[lastRun.endReason]+'，'+lastRun.rate+'×） '+lastRun.lanes.map((lane,i)=>columns[i].label+' 画布 '+lane.displayedCount+'/未解 '+lane.undecodedCount+'/跳 '+lane.skippedCount+' · '+laneTimings(lane)+' · 响点穿越 '+sampled(lane.beatCrossed)+' · 尾音边界穿越 '+sampled(lane.tailCrossed)).join(' / '):'';
    metricsBody.textContent+=' | 同一观察（Main 受理至生成本页时）：目标 PNG 齐 '+fmt(main.targetReadableMs??null)+
      ' · 节拍画格齐 '+fmt(main.openingPicturesReadableMs??null)+' · 节拍同期声准备 '+fmt(main.openingSoundReadyMs??null)+
      ' · 已发布可播 '+fmt(main.firstPlayableMs??null)+' · 完整就绪 '+fmt(main.fullReadyMs??null)+
      ' · 终态见原观察任务；与本页计时不相加。'+(observationDiagnostic.fallback?' 回退：'+({'anchor-unverified':'接点未核实','outside-context':'超出选段','short-window-budget':'短窗不足','frames-missing':'画格不齐','sound-unavailable':'同期声不可用','publication-failed':'局部播放未生成'})[observationDiagnostic.fallback]+'。':'')+(targetInvalid?' 当前目标短片已失效。':'')+
      ' | 本页目标共同画布 F'+(observationDiagnostic.targetFrame??'—')+' '+fmt(targetPairDrawMs)+' · '+rows.join(' / ')+
      '；本页首次共同可播归属 '+originLabel(firstJointReadyOrigin)+'；本页首次起播归属 '+originLabel(firstMediaPlayOrigin)+
      ' | 当前测量段 '+run.number+'（'+run.rate+'×） '+run.lanes.map((lane,i)=>columns[i].label+' '+laneTimings(lane)).join(' / ')+previous+
      '；起播为 play() 确认，穿越为媒体时钟采样区间，未核验具体波形、物理呈现或听感。';
  }
}
if(metricsEl)metricsEl.ontoggle=renderMetrics;
seek.max=String(Math.max(0,length-1));
let loopStart=0, loopEnd=Math.max(0,length-1), explicitLoopEnd=false;
const lastFrame=()=>loop.checked?loopEnd:length-1;
function renderLoop(){
  loopRange.hidden=!loop.checked||!length;
  if(!loopRange.hidden)loopFrames.textContent='F'+columns[0].frames[loopStart].frameIndex+'–F'+columns[0].frames[loopEnd].frameIndex;
}
let index=${Math.max(0, candidates[0]?.frames.findIndex(frame => frame.frameIndex === initialFrame) ?? 0)}, playing=false, clock=0, start=0, scheduled=null, audioEpoch=0;
const pictureLoading='正在准备画面…';
const audioLoading='正在准备同期声…';
let pendingSeek=null, seekRedraw=null;
function draw(canvas,img,box,cachedCtx,bitmap){
  const region=box||{x:0,y:0,width:img.naturalWidth,height:img.naturalHeight};
  if(canvas.width!==region.width)canvas.width=region.width;
  if(canvas.height!==region.height)canvas.height=region.height;
  const ctx=cachedCtx||canvas.getContext('2d');
  ctx.globalCompositeOperation='copy';
  ctx.drawImage(bitmap||img,region.x,region.y,region.width,region.height,0,0,region.width,region.height);
}
function renderReference(){
  if(!referenceImage)return;
  const match=alignedView()?reference.aligned[index]:null;
  const frame=match??reference.real[index];
  if(frame&&referenceImage.getAttribute('src')!==frame.src)referenceImage.src=frame.src;
  const available=!!frame&&referenceImage.complete&&referenceImage.naturalWidth>0;
  referenceCanvas.hidden=!available;
  if(available){
    const region=reference.region;
    const w=referenceImage.naturalWidth,h=referenceImage.naturalHeight;
    draw(referenceCanvas,referenceImage,region&&!full.checked?
      {x:Math.floor(region.x*w),y:Math.floor(region.y*h),width:Math.max(1,Math.floor(region.width*w)),height:Math.max(1,Math.floor(region.height*h))}:null);
  }
  referenceStatus.textContent=(alignedView()&&!match?'未配对 · ':'')+(frame?'原 F'+frame.frameIndex+' · '+frame.sourceTimeMs.toFixed(1)+' ms'+
    (match?' · '+(match.deltaMs>=0?'+':'')+match.deltaMs+' ms':''):'参考原帧不可用');
}
function renderOverlay(){
  overlayPane.hidden=!overlay.value;
  comparisonModeControl.hidden=overlayPane.hidden;
  const mode=comparisonMode.value;
  if(overlayPane.hidden||mode!=='difference')differenceLayer=undefined;
  if(overlayPane.hidden)return;
  const column=columns[Number(overlay.value)];
  const current=column?.frames[index];
  const ghost=mode==='ghost', diff=mode==='difference';
  const a=ghost?current:columns[0]?.frames[index], b=ghost?column?.frames[index-1]:current;
  const first=a?.image, second=b?.image;
  const unavailable=alignedView()?'切回真实时间可核对原景。':
    !a?.src||!b?.src||(ghost?a.frameIndex-1!==b.frameIndex:a.frameIndex!==b.frameIndex)
      ?ghost?'缺少相邻原景，不能显示残影。':'缺少同帧原景，不能对照。':
    !first?.complete||!second?.complete||!first.naturalWidth||!first.naturalHeight||!second.naturalWidth||!second.naturalHeight
      ?'正在读取画格或画格不可用。':
    first.naturalWidth!==second.naturalWidth||first.naturalHeight!==second.naturalHeight?'原景尺寸不同，不能对照。':'';
  overlayPicture.hidden=!!unavailable;overlayStatus.hidden=!unavailable;overlayStatus.textContent=unavailable;
  if(unavailable)return;
  overlayPicture.setAttribute('aria-label',ghost?'当前帧与所选版上一帧残影':diff?'首版与选中版同帧视觉差异':'首版与选中版叠加原景');
  const width=first.naturalWidth,height=first.naturalHeight;
  if(overlayPicture.width!==width)overlayPicture.width=width;
  if(overlayPicture.height!==height)overlayPicture.height=height;
  const context=overlayPicture.getContext('2d');
  context.clearRect(0,0,width,height);
  if(diff){
    // Flatten both on the same background then visualize absolute RGB
    // differences. No pixel read-back of file:// images or synthetic counts.
    differenceLayer??=create('canvas');
    if(differenceLayer.width!==width)differenceLayer.width=width;
    if(differenceLayer.height!==height)differenceLayer.height=height;
    const layer=differenceLayer.getContext('2d');
    layer.fillStyle=context.fillStyle='#101115';
    layer.fillRect(0,0,width,height);layer.drawImage(second,0,0);
    context.fillRect(0,0,width,height);context.drawImage(first,0,0);
    context.globalCompositeOperation='difference';
    try{context.drawImage(differenceLayer,0,0);}finally{context.globalCompositeOperation='source-over';}
    return;
  }
  context.drawImage(first,0,0);
  context.globalAlpha=ghost ? .32 : .5;
  try{context.drawImage(second,0,0);}finally{context.globalAlpha=1;}
}

function loopWrapPositions(backwards){
  if(alignedView()||!loop.checked)return null;
  const span=playing?WARM_AHEAD:1;
  if(!backwards&&index>=loopEnd-WARM_AHEAD&&index<=loopEnd){
    return {start:loopStart,end:Math.min(loopEnd,loopStart+span)};
  }
  if(backwards&&index>=loopStart&&index<=loopStart+WARM_AHEAD){
    return {start:Math.max(loopStart,loopEnd-span),end:loopEnd};
  }
  return null;
}
function updateWindow(){
  activeSrcs.clear();
  if(targetInvalid){
    for(const entry of imagePool.values())releaseSharedImage(entry);
    decodeQueue.length=0;
    return;
  }
  for(const src of boundarySrcs)activeSrcs.add(src);
  if(canIdlePrewarm()){
    for(const src of idlePrewarmed)if(imagePool.has(src))activeSrcs.add(src);
    if(idlePrewarmActive)activeSrcs.add(idlePrewarmActive.src);
  }else if(idlePrewarmed.size||idlePrewarmActive||idleTimer!==null){
    clearIdlePrewarm();
  }
  const warmList=[], seenWarm=new Set();
  const scheduleWarm=entry=>{
    if(!entry||entry.decoded||entry.warming||entry.failed||seenWarm.has(entry.src))return;
    seenWarm.add(entry.src);
    warmList.push(entry);
  };
  const backwards=direction.value==='reverse'||(direction.value==='bounce'&&travel===-1);
  const colPositions=columns.map(column=>{
    const wanted=rowAtPosition(column,index);
    return wanted?column.frames.indexOf(wanted):-1;
  });
  const wrap=loopWrapPositions(backwards);
  for(const [c,column] of columns.entries()){
    const {frames}=column, wantedPosition=colPositions[c];
    const lo=wantedPosition<0?-1:playing?Math.max(0,wantedPosition-(backwards?WARM_AHEAD:KEEP_BEHIND)):Math.max(0,wantedPosition-PAUSED_RADIUS);
    const hi=wantedPosition<0?-1:playing?Math.min(frames.length-1,wantedPosition+(backwards?KEEP_BEHIND:WARM_AHEAD)):Math.min(frames.length-1,wantedPosition+PAUSED_RADIUS);
    if(opening&&(awaitingTail||targetLocal&&playing)){
      for(let p=0;p<Math.min(openingLength,frames.length);p++){
        if(frames[p]?.entry)activeSrcs.add(frames[p].entry.src);
        if(targetLocal)scheduleWarm(frames[p]?.entry);
      }
    }
    for(let p=lo;p<=hi;p++)if(frames[p]?.entry)activeSrcs.add(frames[p].entry.src);
    if(wrap){
      for(let p=wrap.start;p<=wrap.end;p++)if(frames[p]?.entry)activeSrcs.add(frames[p].entry.src);
    }
  }
  retainRepeatingSrcs(colPositions,backwards);
  if(playing){
    const step=backwards?-1:1;
    const diffSrcs=new Set();
    if(columns.length>1){
      for(let offset=1;offset<=WARM_AHEAD;offset++){
        if(!columns.every((col,c)=>colPositions[c]+offset*step>=0&&colPositions[c]+offset*step<col.frames.length))continue;
        const firstSrc=columns[0].frames[colPositions[0]+offset*step]?.entry?.src;
        if(columns.some((col,c)=>c>0&&col.frames[colPositions[c]+offset*step]?.entry?.src!==firstSrc)){
          for(const [c,col] of columns.entries()){
            const src=col.frames[colPositions[c]+offset*step]?.entry?.src;
            if(src)diffSrcs.add(src);
          }
        }
      }
    }
    for(let offset=0;offset<=WARM_AHEAD;offset++){
      for(const [c,column] of columns.entries()){
        const p=colPositions[c]+offset*step;
        if(p>=0&&p<column.frames.length)scheduleWarm(column.frames[p]?.entry);
      }
    }
    if(wrap){
      for(let p=wrap.start;p<=wrap.end;p++)for(const column of columns)scheduleWarm(column.frames[p]?.entry);
    }
    if(diffSrcs.size){
      const curSrcs=new Set(columns.map((col,c)=>col.frames[colPositions[c]]?.entry?.src).filter(Boolean));
      warmList.sort((a,b)=>(curSrcs.has(a.src)?0:diffSrcs.has(a.src)?1:2)-(curSrcs.has(b.src)?0:diffSrcs.has(b.src)?1:2));
    }
  }
  for(const [src,entry] of imagePool){
    if(activeSrcs.has(src)){
      if(!entry.image.hasAttribute('src')){entry.gen++;bindSharedImageHandlers(entry);entry.image.src=src;}
    }else{
      releaseSharedImage(entry);
    }
  }
  decodeQueue=warmList;
  pumpDecodeQueue();
}
function markPendingSeek(){
  const frame=columns[0]?.frames[pendingSeek]?.frameIndex;
  for(const column of columns)column.status.textContent='旧画格 · 等待定位 '+(frame===undefined?'—':'F'+frame);
}
function render(){
  // A late image decode/tail notification must not resubmit the old frame
  // during the pending native drag. Keep the last picture explicitly old
  // until the single coalesced animation frame commits the requested index.
  if(pendingSeek!==null){markPendingSeek();renderMetrics();return;}
  const frameIndex=columns[0]?.frames[index]?.frameIndex;
  renderReference();
  if(pendingSeek===null)seek.value=String(index);
  byId('frame').textContent=frameIndex===undefined?'—':'F'+frameIndex;
  updateWindow();
  let drawnAll=columns.length>0, sharedFrameId;
  let targetDrawnAll=!!observationDiagnostic&&frameIndex===observationDiagnostic.targetFrame&&!alignedView()&&pendingSeek===null&&columns.length>0;
  for(const [columnIndex,column] of columns.entries()){
    const {overall,foot,ctx,footCtx,status,alignment,follow}=column;
    const mapped=alignedView()?alignment?.alignedFrames[index]:null;
    const row=rowAtPosition(column,index);
    const img=row?.image, available=!!img?.complete&&img.naturalWidth>0;
    overall.hidden=!available; foot.hidden=!available||!row.region||full.checked;
    status.textContent=available ? (!follow||row.region||full.checked?'':'未定位跟拍区域，保留原景') : row?.src?'正在读取画格或画格不可用':'画格缺失';
    if(alignedView()) status.textContent=mapped?
      'F'+mapped.frameIndex+' · '+(mapped.deltaMs>=0?'+':'')+mapped.deltaMs+' ms'+(status.textContent?' · '+status.textContent:''):
      '未配对'+(row?' · 真实 F'+row.frameIndex:'')+(status.textContent?' · '+status.textContent:'');
    const laneRun=run.lanes[columnIndex];
    if(available){
      const region=row.region;
      const drawKey=rowDrawKey(row);
      if(column.drawnKey!==drawKey){
        draw(overall,img,null,ctx,row.entry?.image===img?row.entry.bitmap:null);metrics.canvasDrawSubmissions++;
        column.drawnKey=drawKey;
        if(!foot.hidden)draw(foot,img,region,footCtx);
      }
      if(overall===columns[0]?.overall&&metrics.firstFrameDisplayedMs===null)metrics.firstFrameDisplayedMs=performance.now();
      if(observationDiagnostic&&row.frameIndex===observationDiagnostic.targetFrame&&!alignedView()&&pendingSeek===null&&column.drawnKey===drawKey){
        targetDrawMs[columnIndex]??=performance.now();
      }else targetDrawnAll=false;
      if(playing&&row&&laneRun){
        laneRun.displayed.add(row.frameIndex);
        laneRun.undecoded.delete(row.frameIndex);
        laneRun.skipped.delete(row.frameIndex);
        if(columnIndex===0)sharedFrameId=row.frameIndex;
        else if(sharedFrameId!==row.frameIndex)drawnAll=false;
      }
    }else{
      column.drawnKey=null;
      drawnAll=false;targetDrawnAll=false;
      if(playing&&row&&laneRun&&!laneRun.displayed.has(row.frameIndex)){
        laneRun.undecoded.add(row.frameIndex);
        laneRun.skipped.delete(row.frameIndex);
      }
    }
  }
  if(targetDrawnAll)targetPairDrawMs??=performance.now();
  if(playing&&drawnAll&&sharedFrameId!==undefined)run.allDisplayed.add(sharedFrameId);
  renderOverlay();renderMetrics();
}
function invalidatePlayback(){
  if(targetInvalid)return;
  targetInvalid=true;
  run.failed=true;
  stop();interruptRun('target-invalid');
  audio.removeAttribute('src');audio.load();
  audioStatus.textContent=targetLocal?'目标附近共同画声已失效（旧画格），请重新观察':'观察已失效（旧画格），请重新观察';
  if(opening)opening.textContent='已失效 · 旧画格';
  renderMetrics();
}
function failTargetPlayback(){if(targetLocal)invalidatePlayback();}
function replayVerifiedWindow(){
  if(targetInvalid||!length)return;
  // Keep the existing bounded decoded resources and current listening lane;
  // resetting the media clock is not a new decoder or a new WAV load.
  const requestedAt=performance.now();
  interruptRun('replay');
  move(direction.value==='reverse'?lastFrame():firstFrame(),true);
  warmReplayRequestedAt=requestedAt;
  warmReplayStartMs=null;
  startPlayback(targetLocal);
}
function invalidateClock(){
  if(!heldAtFrontier)finishStall();
  if(scheduled!==null)cancelAnimationFrame(scheduled);
  scheduled=null;
  const epoch=++audioEpoch;
  audioTraversal=undefined;
  notifyOpeningWaiter();
  audio.onwaiting=audio.onplaying=audio.onerror=audio.onended=audio.onloadedmetadata=null;
  audio.pause();
  return epoch;
}
function startClock(epoch,position=index){
  if(!playing||epoch!==audioEpoch)return;
  finishStall();
  playedOnce=true;
  if(warmReplayRequestedAt!==null){warmReplayStartMs=performance.now()-warmReplayRequestedAt;warmReplayRequestedAt=null;}
  if(pendingReplay){
    pendingReplay=false;
    if(metrics.replayStartedMs===null)metrics.replayStartedMs=performance.now();
  }
  start=position;clock=performance.now();lastRefresh=clock;
  // Re-anchor after a speed/range change without flipping the current leg.
  const lower=firstFrame(), span=lastFrame()-lower;
  scanSteps=0;
  scanOrigin=travel===1?index-lower:2*span-(index-lower);
  scheduled=requestAnimationFrame(now=>tick(now,epoch));
}
function activateFullAudio(){
  if(tailAudio){audioBase=tailAudio;audioFrontier=audioReadyLength;tailAudio=undefined;}
}
function selectedSound(position){
  const candidate=Number(listen.value);
  const recorded=candidates[candidate];
  // A known unusable opening track stays muted in this window. A clip that
  // legitimately starts only in the verified tail can still enter at its cue.
  if(recorded?.audioError&&!recorded.audioSrc)return recorded;
  return (tailAudio&&position>=audioFrontier?tailAudio:audioBase)[candidate];
}
function audioFailed(epoch){
  if(epoch!==audioEpoch||!playing)return;
  run.failed=true;
  pendingReplay=false;
  stop();interruptRun('audio-failed');audioStatus.textContent='同期声无法播放；请重试或选择静音';renderMetrics();
}
function applyAudioPosition(targetTime,rate){
  audio.playbackRate=rate;
  try{audio.currentTime=targetTime;}catch{/* Clamped once metadata arrives. */}
}
function beginAudioPlayback(epoch,openingReady){
  if(epoch!==audioEpoch||!playing||targetInvalid)return;
  const failed=()=>audioFailed(epoch);
  audio.onerror=failed;
  const start=ready=>{
    if(epoch!==audioEpoch||!playing||targetInvalid)return;
    if(targetLocal&&ready===false){failTargetPlayback();return;}
    const prefixEnd=opening&&(awaitingTail||tailAudio)&&index<audioFrontier;
    if(prefixEnd||observationDiagnostic)audio.onended=()=>{
      if(epoch!==audioEpoch||!playing)return;
      sampleAudioClock(performance.now(),epoch,true);renderMetrics();
      if(prefixEnd&&scheduled===null)startClock(epoch,audio.currentTime*fps);
    };
    audio.play().then(()=>{
      if(targetInvalid||!playing){audio.pause();return;}
      if(epoch!==audioEpoch)return;
      const now=performance.now();
      const lane=run.lanes[Number(listen.value)];
      if(lane)lane.playAcknowledgedMs??=now;
      if(metrics.firstAudibleStartMs===null){metrics.firstAudibleStartMs=now;firstMediaPlayOrigin=candidateOrigin();}
      sampleAudioClock(now,epoch);
      let buffering=false;
      audio.onwaiting=()=>{
        if(epoch!==audioEpoch||!playing||buffering)return;
        buffering=true;audioTraversal=undefined;
        beginStall();
        if(scheduled!==null)cancelAnimationFrame(scheduled);
        scheduled=null;
        audioStatus.textContent=audioLoading;
      };
      audio.onplaying=()=>{
        if(epoch!==audioEpoch||!playing||!buffering)return;
        buffering=false;sampleAudioClock(performance.now(),epoch);
        audioStatus.textContent='';
        startClock(epoch,audio.currentTime*fps);
        renderMetrics();
      };
      audioStatus.textContent='';
      startClock(epoch);
      renderMetrics();
    },failed);
  };
  if(openingReady)openingReady.then(start);
  else start();
}
function syncAudio(waitForOpening){
  cancelQueuedPlay();
  if(targetInvalid)return;
  const muted=listen.value==='mute', selected=selectedSound(index);
  const src=selected?.audioSrc;
  const epoch=invalidateClock();
  const startPictureClock=()=>{
    const ready=targetLocal&&playing?predecodeOpeningPromise(epoch):null;
    if(!ready){startClock(epoch);return;}
    ready.then(complete=>{
      if(epoch!==audioEpoch||!playing||targetInvalid)return;
      if(!complete){failTargetPlayback();return;}
      startClock(epoch);
    });
  };
  if(direction.value!=='forward'){audioStatus.textContent='倒放与往返只看画面；正放可试听同期声';startPictureClock();return;}
  if(alignedView()){audioStatus.textContent='对齐不拉伸同期声；返回真实时间试听';startPictureClock();return;}
  if(heldAtFrontier){audioStatus.textContent='正在补齐后续画格…';return;}
  if(!src){
    if(audio.hasAttribute('src')){audio.removeAttribute('src');audio.load();}
    audioStatus.textContent=muted?'已静音':selected?.audioError??'这版没有同期声';
    startPictureClock();
    return;
  }
  audioStatus.textContent='';
  const targetTime=index/fps, rate=playRate();
  const changed=audio.getAttribute('src')!==src;
  const needsReload=!changed&&!!audio.error;
  if(changed)audio.src=src;
  else if(needsReload)audio.load();
  applyAudioPosition(targetTime,rate);
  if(changed||needsReload||audio.readyState<1){
    // Re-apply once metadata arrives so Chromium does not drop currentTime back
    // to 0 after switching WAV sources or reloading from a paused load error.
    audio.onloadedmetadata=()=>{
      if(epoch!==audioEpoch)return;
      audio.onloadedmetadata=null;
      applyAudioPosition(targetTime,rate);
    };
  }
  if(playing){
    const openingReady=(waitForOpening||targetLocal)?predecodeOpeningPromise(epoch):null;
    audioStatus.textContent=openingReady?pictureLoading:audioLoading;
    beginAudioPlayback(epoch,openingReady);
  }
}
function stop(preserveWarm=false){
  cancelQueuedPlay();
  playing=false;
  pendingReplay=false;
  warmReplayRequestedAt=null;
  decodeQueue.length=0;
  if(preserveWarm&&canIdlePrewarm()){
    idlePaused=false;
    for(const [src,entry] of imagePool){
      if(entry.decoded&&entry.image.hasAttribute('src'))idlePrewarmed.add(src);
    }
  }else{
    idlePaused=true;
    clearIdlePrewarm();
  }
  finishStall();
  if(heldAtFrontier||audioStatus.textContent===audioLoading||audioStatus.textContent===pictureLoading)audioStatus.textContent='';
  heldAtFrontier=false;invalidateClock();updateWindow();updatePlayControls();renderMetrics();
  if(preserveWarm&&canIdlePrewarm())scheduleIdlePrewarm();
}
function move(value,preserveWarm=false){
  if(seekRedraw!==null)cancelAnimationFrame(seekRedraw);
  seekRedraw=null;pendingSeek=value;stop(preserveWarm);
  index=Math.max(0,Math.min(length-1,value));
  travel=index===lastFrame()?-1:1;pendingSeek=null;
  render();
}
function queueSeek(){
  pendingSeek=Number(seek.value);stop();interruptRun('seek');markPendingSeek();renderMetrics();
  if(seekRedraw===null)seekRedraw=requestAnimationFrame(()=>{
    seekRedraw=null;
    if(pendingSeek!==null)move(pendingSeek);
  });
}
function holdFrontier(){
  if(!heldAtFrontier){
    if(length-1>index)markSkippedRange(index,length-1);
    beginStall();
  }
  index=length-1;heldAtFrontier=true;invalidateClock();render();
  audioStatus.textContent='正在补齐后续画格…';
  renderMetrics();
}
function scan(epoch,steps){
  const lower=firstFrame(), upper=lastFrame(), span=upper-lower;
  if(span<=0){move(lower);return;}
  const reverse=direction.value==='reverse';
  const limit=reverse?start-lower:2*span-scanOrigin;
  const finished=!loop.checked&&steps>limit;
  if(finished)steps=limit;
  const prevSteps=scanSteps;
  const elapsedSteps=steps-prevSteps;
  scanSteps=steps;
  const frames=span+1, end=2*span;
  const posAt=step=>{
    if(reverse){
      const raw=start-step;
      if(raw>=lower)return raw;
      return upper-((lower-1-raw)%frames);
    }
    const phase=(scanOrigin+step)%end;
    return phase<=span?lower+phase:upper-(phase-span);
  };
  const wrapsAt=step=>{
    if(!loop.checked)return false;
    if(reverse){
      const raw=start-step;
      return raw<lower&&((lower-1-raw)%frames)===0;
    }
    return (scanOrigin+step)%end===0;
  };
  if(elapsedSteps>0){
    const period=reverse?frames:end;
    const startStep=loop.checked&&elapsedSteps>2*period?steps-2*period+1:prevSteps+1;
    for(let step=startStep;step<=steps;step++){
      if(wrapsAt(step))beginRun();
      if(step<steps)markSkippedPosition(posAt(step));
    }
    if(!reverse)travel=((scanOrigin+steps)%end)<span?1:-1;
    index=posAt(steps);render();
  }
  if(finished){move(lower,true);return;}
  scheduled=requestAnimationFrame(nextNow=>tick(nextNow,epoch));
}
let lastRefresh=0;
function tick(now,epoch){
  if(!playing||epoch!==audioEpoch)return;
  scheduled=null;
  const refreshGap=now-lastRefresh;
  lastRefresh=now;
  sampleAudioClock(now,epoch);
  const delta=Math.max(0,now-clock)*fps/1000*playRate();
  if(direction.value!=='forward'){scan(epoch,Math.floor(delta));return;}
  const audible=!alignedView()&&audio.hasAttribute('src');
  // Follow the media clock when it drifts. Never seek over a slow audio buffer.
  let offset=Math.floor(start+delta);
  if(audible&&!audio.paused&&!audio.ended){
    const drift=audio.currentTime-offset/fps;
    const driftMs=Math.round(Math.abs(drift)*1000);
    if(driftMs>metrics.maxAudioDriftMs)metrics.maxAudioDriftMs=driftMs;
    if(Math.abs(drift)>.16){
      start=audio.currentTime*fps;clock=now;offset=Math.floor(start);
    }
  }
  // After a burst of late refreshes, submit the earliest recoverable pose
  // once per real refresh. Leave the WAV and the original clock running.
  if(audible&&!audio.paused&&!audio.ended&&offset>index+1&&offset<length&&audio.currentTime>index/fps){
    const mediaTime=audio.currentTime;
    if(offset===index+2&&mediaTime<offset/fps)offset--;
    else if(!loop.checked&&playRate()===1&&refreshGap<=3000/fps&&offset<length-1&&
        !(index<audioFrontier&&offset>=audioFrontier)){
      // At 24 fps allow about two frame durations (85 ms) from the pose's
      // start. Skip only expired poses. Never queue frames across a long stall.
      offset=Math.min(offset,Math.max(index+1,offset-3,Math.ceil((mediaTime-.085)*fps)));
    }
    metrics.maxAudioDriftMs=Math.max(metrics.maxAudioDriftMs,Math.round(Math.abs(mediaTime-offset/fps)*1000));
  }
  // A nearby RAF clock can be slightly ahead of the media. Do not replace a
  // still-playing opening WAV before it has actually reached its boundary.
  if(audible&&(awaitingTail||tailAudio)&&index<audioFrontier&&offset>=audioFrontier&&
      !audio.ended&&audio.currentTime<audioFrontier/fps)offset=audioFrontier-1;
  if(tailAudio&&index<audioFrontier&&offset>=audioFrontier&&(!loop.checked||loopEnd>=audioFrontier)&&
      selectedSound(index)?.audioSrc!==selectedSound(audioFrontier)?.audioSrc)offset=audioFrontier;
  // The first RAF can lead actual sound output by one audio buffer. Let
  // the last syllable finish on the media clock before stopping the run.
  if(!awaitingTail&&!loop.checked&&offset>=length&&audible&&!audio.paused&&!audio.ended&&
      Number.isFinite(audio.duration)&&audio.currentTime<Math.min(audio.duration,length/fps))offset=length-1;
  if(offset>=length&&!loop.checked){
    if(!awaitingTail){
      const endIndex=length-1;
      if(endIndex>index){
        markSkippedRange(index,endIndex);
        index=endIndex;
        render();
      }
      move(endIndex,true);return;
    }
    // Audio is physically limited to the verified opening. Preserve intent to
    // play, but keep the shared cursor inside the available frame intersection.
    holdFrontier();return;
  }
  const wrapped=loop.checked&&offset>loopEnd;
  // Restart audible playback at the marked entry, even after a late refresh.
  // Only the silent clock can carry the remaining fraction into the next lap.
  const next=loop.checked
    ? wrapped ? audible ? loopStart : loopStart+(offset-loopStart)%(loopEnd-loopStart+1) : Math.max(loopStart,offset)
    : offset;
  let changeSound=false;
  if(wrapped){
    markSkippedRange(index,loopEnd+1);
    activateFullAudio();
    beginRun();
    markSkippedRange(loopStart-1,next);
  }
  if(next!==index||wrapped){
    // Keep the already playing WAV through the opening boundary. At the first
    // new frame seek the full, same-origin soundtrack on its original clock.
    const crossesTail=!!tailAudio&&((index<audioFrontier)!==(next<audioFrontier));
    changeSound=crossesTail&&selectedSound(index)?.audioSrc!==selectedSound(next)?.audioSrc;
    const clampedNext=changeSound&&!wrapped&&next>=audioFrontier?audioFrontier:next;
    if(!wrapped&&clampedNext>index+1)markSkippedRange(index,clampedNext);
    index=clampedNext;
    if(crossesTail&&index>=audioFrontier)activateFullAudio();
    render();
  }
  if(wrapped){
    if(audible){pendingReplay=true;syncAudio();return;}
    if(metrics.replayStartedMs===null)metrics.replayStartedMs=performance.now();
    // Subtract whole laps without losing the fractional part of this refresh.
    start-=offset-next;
  }else if(changeSound){syncAudio();return;}
  scheduled=requestAnimationFrame(nextNow=>tick(nextNow,epoch));
}
function startPlayback(previewOnly){
  if(playing){stop();interruptRun('pause');renderMetrics();return;}
  if(!length||targetInvalid)return;
  if(pendingSeek!==null)move(pendingSeek);
  // Start a continuous pass on one soundtrack. The separate opening preview
  // remains immediately available even when rendering is slower than playback.
  if(!previewOnly&&awaitingTail&&!loop.checked&&direction.value==='forward'){
    queuedFullPlay=true;
    audioStatus.textContent='整段备齐后自动播放';
    updatePlayControls();
    return;
  }
  if(direction.value==='forward'&&awaitingTail&&!loop.checked&&index===lastFrame()){
    playing=true;updatePlayControls();holdFrontier();return;
  }
  const lower=firstFrame(), upper=lastFrame();
  if(direction.value==='reverse'&&(index<=lower||index>upper))index=upper;
  if(direction.value==='bounce'&&(index<lower||index>upper))index=lower;
  if(direction.value==='forward'&&(index<lower||index>=upper))index=lower;
  if(index===lower||index===upper)travel=index===upper?-1:1;
  activateFullAudio();
  const replayEntry=direction.value==='reverse'?upper:lower;
  if(playedOnce&&index===replayEntry){
    if(!observationDiagnostic||run.started||run.number===0)beginRun();
    pendingReplay=true;
  }else if(!playedOnce&&(!observationDiagnostic||run.number===0)){
    beginRun();
  }
  run.started=true;
  idlePaused=false;
  pauseIdlePrewarm();
  playing=true;updatePlayControls();render();syncAudio(true);
}
play.onclick=()=>queuedFullPlay?cancelQueuedPlay():startPlayback(false);
playOpening.onclick=()=>{cancelQueuedPlay();startPlayback(true);};
function setLoopBoundary(edge){
  if(!loop.checked||!length)return;
  const position=pendingSeek??index;
  if(edge==='start'){
    loopStart=position;
    if(loopStart>loopEnd){loopEnd=length-1;explicitLoopEnd=false;}
  }else if(edge==='end'){
    loopEnd=position;explicitLoopEnd=true;
    if(loopEnd<loopStart)loopStart=0;
  }else{loopStart=0;loopEnd=length-1;explicitLoopEnd=false;}
  interruptRun('loop-range');move(position);renderLoop();syncAudio();
}
loop.onchange=()=>{
  cancelQueuedPlay();
  if(observationDiagnostic)changeRun('loop');
  updatePlayControls();
  renderLoop();
  if(playing&&loop.checked&&(heldAtFrontier||index<loopStart||index>loopEnd)){
    finishStall();heldAtFrontier=false;index=loopStart;render();syncAudio();
  }else{
    render();
    if(playing&&direction.value!=='forward')syncAudio();
  }
};
byId('mark-loop-start').onclick=()=>setLoopBoundary('start');
byId('mark-loop-end').onclick=()=>setLoopBoundary('end');
byId('clear-loop-range').onclick=()=>setLoopBoundary('all');
byId('prev').onclick=()=>{interruptRun('step');move((pendingSeek??index)-1);};byId('next').onclick=()=>{interruptRun('step');move((pendingSeek??index)+1);};
seek.oninput=queueSeek;
seek.onchange=()=>{activateFullAudio();interruptRun('seek');move(Number(seek.value));syncAudio();};
viewClock.onchange=()=>{stop();interruptRun('clock');render();syncAudio();};
full.onchange=render;overlay.onchange=renderOverlay;comparisonMode.onchange=renderOverlay;
listen.onchange=()=>{activateFullAudio();changeRun('candidate');syncAudio();renderMetrics();};
direction.onchange=()=>{
  updatePlayControls();
  activateFullAudio();
  finishStall();
  heldAtFrontier=false;
  travel=index===lastFrame()?-1:1;
  changeRun('direction');
  syncAudio();renderMetrics();
};
speed.onchange=()=>{byId('custom-speed-control').hidden=speed.value!=='custom';changeRun('rate');syncAudio();renderMetrics();};
customSpeed.onchange=()=>{
  const value=Number(customSpeed.value);
  if(!Number.isFinite(value)||value<.25||value>2){customSpeed.value=String(customRate);return;}
  customRate=value;
  changeRun('rate');
  syncAudio();renderMetrics();
};
if(referenceImage){referenceImage.onload=render;referenceImage.onerror=render;}
for(const event of ['progress','canplay','loadeddata','waiting','playing','seeking','seeked','emptied','error','durationchange'])
  audio.addEventListener(event,renderMetrics);
document.addEventListener('visibilitychange',renderMetrics);
updatePlayControls();syncAudio();renderLoop();render();scheduleIdlePrewarm();
if(awaitingTail)opening.textContent='可先看已核验的开头。后续补齐时在本窗口继续。';
let decodingTail=false, queuedTail;
function receiveTail(update){
  if(!awaitingTail||targetInvalid)return;
  if(decodingTail){queuedTail={update};return;}
  const failTail=()=>{
    awaitingTail=false;
    cancelQueuedPlay();
    updatePlayControls();
    finishStall();
    if(heldAtFrontier)stop();
    opening.textContent='保留至 F'+columns[0].frames.at(-1).frameIndex+' 的已核验画格，后续未能完整补齐。';
    renderMetrics();
  };
  const boundary=columns[0].frames.at(-1).frameIndex;
  const additional=update?.lanes?.[0]?.frames?.length??0;
  if(!additional||update.afterFrame!==boundary||update.lanes.length!==columns.length||
      (!update.progressiveAudio&&(update.more||length>openingLength)&&(audioBase.some(lane=>lane.audioSrc)||update.lanes.some(lane=>lane.audioSrc)))||
      update.lanes.some(lane=>lane.frames.length!==additional||
        lane.frames.some((row,i)=>row.frameIndex!==boundary+i+1||!row.src))){
    failTail();return;
  }
  decodingTail=true;
  const rows=update.lanes.map(lane=>lane.frames.map(row=>({...row,image:new Image(),appended:true})));
  const remaining=Array(additional).fill(columns.length);
  const wholeTail=update.progressiveAudio||candidates.some(lane=>lane.follow)||audioBase.some(lane=>lane.audioSrc)||update.lanes.some(lane=>lane.audioSrc);
  let published=0;
  function publishReady(){
    if(targetInvalid)return;
    let end=published;
    while(remaining[end]===0)end++;
    // Audio and tracked crops switch as a full interval. Only plain silent
    // comparisons may advance through a partially decoded packet.
    if(end===published||(wholeTail&&end<additional))return;
    decodingTail=end<additional;
    awaitingTail=decodingTail||update.more===true;
    for(const [i,column] of columns.entries()){
      const ready=rows[i].slice(published,end).map(row=>{
        const entry=adoptSharedImage(row.src,row.image);
        if(!wholeTail){
          boundarySrcs.add(row.src);
          while(boundarySrcs.size>columns.length*2)boundarySrcs.delete(boundarySrcs.values().next().value);
        }
        return sharedRow(row,entry);
      });
      column.frames.push(...ready);
    }
    const oldLength=length;
    length+=end-published;published=end;seek.max=String(length-1);
    markDifferingPairs(oldLength,length);
    if(!awaitingTail||update.progressiveAudio){
      tailAudio=update.lanes;
      audioReadyLength=length;
      if(!awaitingTail)metrics.fullReadyAtMs=performance.now();
      if(!playing||index>=audioFrontier)activateFullAudio();
    }
    if(!explicitLoopEnd)loopEnd=length-1;
    opening.textContent='已补齐至 F'+columns[0].frames.at(-1).frameIndex+(awaitingTail?'，剩余画格仍在生成。':'。');
    updatePlayControls();
    if(queuedFullPlay&&!awaitingTail){
      cancelQueuedPlay();
      startPlayback(false);
    }else if(heldAtFrontier){
      finishStall();
      heldAtFrontier=false;index=oldLength;activateFullAudio();render();syncAudio();
    }else{
      render();
      if(playing&&direction.value!=='forward')syncAudio();
    }
    renderLoop();
    renderMetrics();
    if(!playing&&!idlePaused)scheduleIdlePrewarm();
    if(decodingTail)return;
    const next=queuedTail;queuedTail=undefined;
    if(next&&awaitingTail)receiveTail(next.update);
  }
  const invalidImage=()=>{
    if(!awaitingTail)return;
    queuedTail=undefined;
    for(const lane of rows)for(const row of lane.slice(published)){
      row.image.onload=row.image.onerror=null;row.image.removeAttribute('src');
    }
    failTail();
  };
  for(const lane of rows)for(const [position,row] of lane.entries()){
    row.image.onload=()=>{
      if(targetInvalid){row.image.onload=row.image.onerror=null;row.image.removeAttribute('src');return;}
      if(!row.image.naturalWidth||!row.image.naturalHeight){invalidImage();return;}
      row.image.onload=null;
      if(--remaining[position]===0)publishReady();
    };
    row.image.onerror=()=>{if(targetInvalid){row.image.onload=row.image.onerror=null;row.image.removeAttribute('src');return;}invalidImage();};
    row.image.src=row.src;
  }
}
if(targetLocal&&!targetInvalid)globalThis.rehearsalPlayback.onTail(()=>failTargetPlayback());
else if(awaitingTail)globalThis.rehearsalPlayback.onTail(receiveTail);
globalThis.rehearsalPlayback?.onControl?.(control=>{
  if(control==='invalidate')invalidatePlayback();
  else if(control==='replay')replayVerifiedWindow();
  else if(control==='pause'&&!targetInvalid){stop(true);interruptRun('pause');renderMetrics();}
});
</script></html>`;
}
