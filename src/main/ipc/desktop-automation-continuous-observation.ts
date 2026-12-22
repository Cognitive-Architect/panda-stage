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

export async function writeContinuousComparison(directory: string, fps: number,
  candidates: ComparisonCandidates,
  register: (file: string, identity: BigIntStats) => void,
  retryId?: string,
  reference?: ReferenceLane,
  prefix?: { endFrame: number; muted?: true },
  initialFrame?: number,
): Promise<string> {
  const file = path.join(directory, retryId ? 'continuous-comparison-' + retryId + '.html' : 'continuous-comparison.html');
  const handle = await open(file, 'wx');
  try {
    await handle.writeFile(comparisonHtml(directory, fps, candidates, reference, prefix, initialFrame));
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
  reference?: ReferenceLane, prefix?: { endFrame: number; muted?: true }, initialFrame?: number,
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
      candidates[0]!.frames.at(-1)!.frameIndex + '；完整范围至 F' + prefix.endFrame + '，生成后从排练面板打开。</p>' : ''}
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
<details id="playback-metrics"><summary>回放统计</summary><output id="playback-metrics-body"></output></details>
<section id="overlay-pane" hidden aria-label="画面对照"><canvas id="overlay-picture" aria-label="首版与选中版叠加原景" hidden></canvas><p id="overlay-status" role="status" hidden></p></section>
<main id="lanes"></main>
<script>
const candidates=${data}, fps=${fps}, reference=${referenceData}, authoredLabels=${JSON.stringify(AuthoredReviewIssueLabels)};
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
const columns=candidates.map(candidate=>{
  const section=create('section'), title=create('h2'), overall=create('canvas'), foot=create('canvas'), status=create('p');
  title.textContent=candidate.label; overall.setAttribute('aria-label','原景'); foot.setAttribute('aria-label','跟拍区域');
  section.append(title,overall,foot,status); lanes.append(section);
  if(candidate.audit){
    const audit=create('details'), heading=create('summary');
    heading.textContent='审片疑点 · 成像与听感仍需人工核对';audit.append(heading);
    const labels={'off-canvas':'锚点出画','invisible-layer':'图层不可见','missing-asset':'未求出素材','parent-fallback':'装配回退','layer-overlap':'锚点接近','support-drift':'固定支撑点位移','contact-sound-clock':'接触声时序偏移'};
    for(const item of candidate.audit.findings){
      const line=create('p'), button=create('button');
      const target=candidate.frames.findIndex(frame=>frame.frameIndex===item.frame&&frame.src);
      button.type='button';button.disabled=target<0;button.textContent='F'+item.frame+' · '+labels[item.code];
      button.onclick=()=>{viewClock.value='real';move(target);syncAudio();};
      line.append(button);audit.append(line);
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
  return {overall,foot,status,follow:candidate.follow,alignment:candidate.alignment,frames:candidate.frames.map(row=>{
    const image=row.src ? new Image() : null;
    return {...row,image};
  })};
});
let length=columns[0]?.frames.length??0;
const opening=byId('opening-range'), openingLength=length;
let awaitingTail=!!opening&&typeof globalThis.rehearsalPlayback?.onTail==='function';
const playOpening=byId('play-opening');
let queuedFullPlay=false;
function updatePlayControls(){
  const canQueue=awaitingTail&&!loop.checked&&direction.value==='forward';
  playOpening.hidden=!canQueue||playing;
  play.textContent=playing?'暂停':queuedFullPlay?'取消等待':canQueue?'整段连播':'播放';
}
function cancelQueuedPlay(){
  if(!queuedFullPlay)return;
  queuedFullPlay=false;
  audioStatus.textContent='';
  updatePlayControls();
}
let heldAtFrontier=false, tailAudio, preferFullAudio=false, playedOnce=false, pendingReplay=false;
let run={number:0,displayed:new Set(),skipped:0,failed:false}, lastRun=null;
let stallCount=0, stallTotalMs=0, stallStartedAt=null;
const metrics={firstFrameDisplayedMs:null,firstAudibleStartMs:null,fullReadyAtMs:(awaitingTail||opening)?null:0,replayStartedMs:null,maxAudioDriftMs:0};
const metricsEl=byId('playback-metrics'), metricsBody=byId('playback-metrics-body');
function beginRun(){
  if(run.number>0&&!run.failed)lastRun={displayed:run.displayed.size,skipped:run.skipped};
  run={number:run.number+1,displayed:new Set(),skipped:0,failed:false};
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
function snapshotMetrics(){
  const primary=columns[0]?.frames??[];
  const preparedCount=primary.filter(row=>row.image?.complete&&row.image.naturalWidth>0).length;
  const liveStallMs=stallStartedAt===null?0:Math.max(0,performance.now()-stallStartedAt);
  return {firstFrameDisplayedMs:metrics.firstFrameDisplayedMs,firstAudibleStartMs:metrics.firstAudibleStartMs,
    fullReadyAtMs:metrics.fullReadyAtMs,replayStartedMs:metrics.replayStartedMs,
    preparedCount,displayedCount:run.displayed.size,skippedCount:run.skipped,lastRun,
    stallCount,stallMs:Math.round(stallTotalMs+liveStallMs),maxAudioDriftMs:metrics.maxAudioDriftMs};
}
function renderMetrics(){
  if(!metricsEl?.open||!metricsBody)return;
  const m=snapshotMetrics(), fmt=v=>v===null?'—':Math.round(v)+' ms';
  const prev=m.lastRun?' · 上轮 实显 '+m.lastRun.displayed+' 帧 · 跳 '+m.lastRun.skipped+' 帧':'';
  metricsBody.textContent='自打开页：首画面 '+fmt(m.firstFrameDisplayedMs)+' · 首声 '+fmt(m.firstAudibleStartMs)+' · 尾段备齐 '+fmt(m.fullReadyAtMs)+' · 重播 '+fmt(m.replayStartedMs)+
    ' · 已备 '+m.preparedCount+'/'+length+' 帧 · 实显 '+m.displayedCount+' 帧 · 跳 '+m.skippedCount+' 帧'+prev+' · 停顿 '+m.stallCount+' 次/'+m.stallMs+' ms · 最大音画差 '+m.maxAudioDriftMs+' ms';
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
const audioLoading='正在准备同期声…';
let pendingSeek=null, seekRedraw=null;
function draw(canvas,img,box){
  const region=box||{x:0,y:0,width:img.naturalWidth,height:img.naturalHeight};
  if(canvas.width!==region.width)canvas.width=region.width;
  if(canvas.height!==region.height)canvas.height=region.height;
  const ctx=canvas.getContext('2d');
  ctx.globalCompositeOperation='copy';
  ctx.drawImage(img,region.x,region.y,region.width,region.height,0,0,region.width,region.height);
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

function render(){
  const frameIndex=columns[0]?.frames[index]?.frameIndex;
  renderReference();
  if(pendingSeek===null)seek.value=String(index);
  byId('frame').textContent=frameIndex===undefined?'—':'F'+frameIndex;
  for(const column of columns){
    const {overall,foot,status,frames,alignment,follow}=column;
    const mapped=alignedView()?alignment?.alignedFrames[index]:null;
    const wanted=mapped?frames.find(row=>row.frameIndex===mapped.frameIndex):frames[index];
    const wantedPosition=frames.indexOf(wanted);
    for(const [position,row] of frames.entries()){
      if(!row.image)continue;
      if(row.appended || (opening&&position<openingLength) || (wantedPosition>=0&&Math.abs(wantedPosition-position)<=2) || (!alignedView()&&loop.checked&&index>=loopEnd-1&&index<=loopEnd&&position>=loopStart&&position<=loopStart+1)){
        if(!row.image.hasAttribute('src'))row.image.src=row.src;
      }else if(row.image.hasAttribute('src')) row.image.removeAttribute('src');
    }
    // Image load completion does not imply the PNG is decoded for drawing.
    if(playing&&!alignedView()&&direction.value==='forward'&&column.lastWarm!==index){
      const firstAhead=column.lastWarm===index-1?2:1;
      column.lastWarm=index;
      for(let ahead=firstAhead;ahead<=2;ahead++)frames[index+ahead]?.image?.decode?.().catch(()=>{});
    }
    const row=wanted, img=row?.image, available=!!img?.complete&&img.naturalWidth>0;
    overall.hidden=!available; foot.hidden=!available||!row.region||full.checked;
    status.textContent=available ? (!follow||row.region||full.checked?'':'未定位跟拍区域，保留原景') : row?.src?'正在读取画格或画格不可用':'画格缺失';
    if(alignedView()) status.textContent=mapped?
      'F'+mapped.frameIndex+' · '+(mapped.deltaMs>=0?'+':'')+mapped.deltaMs+' ms'+(status.textContent?' · '+status.textContent:''):
      '未配对'+(row?' · 真实 F'+row.frameIndex:'')+(status.textContent?' · '+status.textContent:'');
    if(available){
      draw(overall,img,null);
      if(overall===columns[0]?.overall){
        if(metrics.firstFrameDisplayedMs===null)metrics.firstFrameDisplayedMs=performance.now();
        if(playing&&row)run.displayed.add(row.frameIndex);
      }
      if(!foot.hidden)draw(foot,img,row.region);
    }
  }
  renderOverlay();
}
function invalidateClock(){
  if(!heldAtFrontier)finishStall();
  if(scheduled!==null)cancelAnimationFrame(scheduled);
  scheduled=null;
  const epoch=++audioEpoch;
  audio.onwaiting=audio.onplaying=audio.onerror=audio.onended=audio.onloadedmetadata=null;
  audio.pause();
  return epoch;
}
function startClock(epoch,position=index){
  if(!playing||epoch!==audioEpoch)return;
  finishStall();
  playedOnce=true;
  if(pendingReplay){
    pendingReplay=false;
    if(metrics.replayStartedMs===null)metrics.replayStartedMs=performance.now();
  }
  start=position;clock=performance.now();
  // Re-anchor after a speed/range change without flipping the current leg.
  const lower=firstFrame(), span=lastFrame()-lower;
  scanSteps=0;
  scanOrigin=travel===1?index-lower:2*span-(index-lower);
  scheduled=requestAnimationFrame(now=>tick(now,epoch));
}
function activateFullAudio(){
  if(tailAudio)preferFullAudio=true;
}
function selectedSound(position){
  const candidate=Number(listen.value);
  const recorded=candidates[candidate];
  // A known unusable opening track stays muted in this window. A clip that
  // legitimately starts only in the verified tail can still enter at its cue.
  if(recorded?.audioError&&!recorded.audioSrc)return recorded;
  return (tailAudio&&(preferFullAudio||position>=openingLength)?tailAudio:candidates)[candidate];
}
function audioFailed(epoch){
  if(epoch!==audioEpoch||!playing)return;
  run.failed=true;
  pendingReplay=false;
  stop();audioStatus.textContent='同期声无法播放；请重试或选择静音';
}
function applyAudioPosition(targetTime,rate){
  audio.playbackRate=rate;
  try{audio.currentTime=targetTime;}catch{/* Clamped once metadata arrives. */}
}
function beginAudioPlayback(epoch){
  if(epoch!==audioEpoch||!playing)return;
  const failed=()=>audioFailed(epoch);
  audio.onerror=failed;
  if(opening&&!preferFullAudio&&index<openingLength)audio.onended=()=>{
    if(epoch!==audioEpoch||!playing||scheduled!==null)return;
    startClock(epoch,audio.currentTime*fps);
  };
  audio.play().then(()=>{
    if(epoch!==audioEpoch||!playing)return;
    const now=performance.now();
    if(metrics.firstAudibleStartMs===null)metrics.firstAudibleStartMs=now;
    let buffering=false;
    audio.onwaiting=()=>{
      if(epoch!==audioEpoch||!playing||buffering)return;
      buffering=true;
      beginStall();
      if(scheduled!==null)cancelAnimationFrame(scheduled);
      scheduled=null;
      audioStatus.textContent=audioLoading;
    };
    audio.onplaying=()=>{
      if(epoch!==audioEpoch||!playing||!buffering)return;
      buffering=false;
      audioStatus.textContent='';
      startClock(epoch,audio.currentTime*fps);
      renderMetrics();
    };
    audioStatus.textContent='';
    startClock(epoch);
    renderMetrics();
  },failed);
}
function syncAudio(){
  cancelQueuedPlay();
  const muted=listen.value==='mute', selected=selectedSound(index);
  const src=selected?.audioSrc;
  const epoch=invalidateClock();
  if(direction.value!=='forward'){audioStatus.textContent='倒放与往返只看画面；正放可试听同期声';startClock(epoch);return;}
  if(alignedView()){audioStatus.textContent='对齐不拉伸同期声；返回真实时间试听';startClock(epoch);return;}
  if(heldAtFrontier){audioStatus.textContent='正在补齐后续画格…';return;}
  if(!src){
    if(audio.hasAttribute('src')){audio.removeAttribute('src');audio.load();}
    audioStatus.textContent=muted?'已静音':selected?.audioError??'这版没有同期声';
    startClock(epoch);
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
    audioStatus.textContent=audioLoading;
    beginAudioPlayback(epoch);
  }
}
function stop(){
  cancelQueuedPlay();
  playing=false;
  pendingReplay=false;
  finishStall();
  if(heldAtFrontier||audioStatus.textContent===audioLoading)audioStatus.textContent='';
  heldAtFrontier=false;invalidateClock();updatePlayControls();renderMetrics();
}
function move(value){
  if(seekRedraw!==null)cancelAnimationFrame(seekRedraw);
  seekRedraw=null;pendingSeek=null;stop();
  index=Math.max(0,Math.min(length-1,value));
  travel=index===lastFrame()?-1:1;
  render();
}
function queueSeek(){
  stop();pendingSeek=Number(seek.value);
  if(seekRedraw===null)seekRedraw=requestAnimationFrame(()=>{
    seekRedraw=null;
    if(pendingSeek!==null)move(pendingSeek);
  });
}
function holdFrontier(){
  if(!heldAtFrontier){
    if(length-1>index)run.skipped+=length-1-index-1;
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
  const elapsedSteps=steps-scanSteps;
  scanSteps=steps;
  let next;
  if(reverse){
    next=start-steps;
    if(next<lower){
      const frames=span+1;
      next=upper-((lower-1-next)%frames);
    }
  }else{
    const end=2*span, distance=scanOrigin+steps;
    const phase=distance%end;
    travel=phase<span?1:-1;
    next=phase<=span?lower+phase:upper-(phase-span);
  }
  if(elapsedSteps>0){
    run.skipped+=elapsedSteps-1;
    index=next;render();
  }
  if(finished){move(lower);return;}
  scheduled=requestAnimationFrame(nextNow=>tick(nextNow,epoch));
}
function tick(now,epoch){
  if(!playing||epoch!==audioEpoch)return;
  scheduled=null;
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
  // If one refresh is late but the audio has not reached the next frame
  // yet, show the intervening pose now and catch up on the next refresh.
  if(audible&&!audio.paused&&!audio.ended&&offset===index+2&&offset<length&&
      audio.currentTime>index/fps&&audio.currentTime<offset/fps)offset--;
  // A nearby RAF clock can be slightly ahead of the media. Do not replace a
  // still-playing opening WAV before it has actually reached its boundary.
  if(audible&&(awaitingTail||tailAudio)&&!preferFullAudio&&index<openingLength&&offset>=openingLength&&
      !audio.ended&&audio.currentTime<openingLength/fps)offset=openingLength-1;
  if(tailAudio&&!preferFullAudio&&index<openingLength&&offset>=openingLength&&(!loop.checked||loopEnd>=openingLength)&&
      selectedSound(index)?.audioSrc!==selectedSound(openingLength)?.audioSrc)offset=openingLength;
  // The first RAF can lead actual sound output by one audio buffer. Let
  // the last syllable finish on the media clock before stopping the run.
  if(!awaitingTail&&!loop.checked&&offset>=length&&audible&&!audio.paused&&!audio.ended&&
      Number.isFinite(audio.duration)&&audio.currentTime<Math.min(audio.duration,length/fps))offset=length-1;
  if(offset>=length&&!loop.checked){
    if(!awaitingTail){
      const endIndex=length-1;
      if(endIndex>index){
        run.skipped+=endIndex-index-1;
        index=endIndex;
        render();
      }
      move(endIndex);return;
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
    run.skipped+=Math.max(0,loopEnd-index);
    activateFullAudio();
    beginRun();
    run.skipped=next-loopStart;
  }
  if(next!==index||wrapped){
    // Keep the already playing WAV through the opening boundary. At the first
    // new frame seek the full, same-origin soundtrack on its original clock.
    const crossesTail=!!tailAudio&&!preferFullAudio&&((index<openingLength)!==(next<openingLength));
    changeSound=crossesTail&&selectedSound(index)?.audioSrc!==selectedSound(next)?.audioSrc;
    const clampedNext=changeSound&&!wrapped&&next>=openingLength?openingLength:next;
    if(!wrapped&&clampedNext>index+1)run.skipped+=clampedNext-index-1;
    index=clampedNext;
    if(changeSound&&index>=openingLength)activateFullAudio();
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
  if(playing){stop();return;}
  if(!length)return;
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
  if(playedOnce&&index===lower){
    beginRun();
    pendingReplay=true;
  }else if(!playedOnce){
    beginRun();
  }
  playing=true;updatePlayControls();render();syncAudio();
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
  move(position);renderLoop();syncAudio();
}
loop.onchange=()=>{
  cancelQueuedPlay();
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
byId('prev').onclick=()=>move((pendingSeek??index)-1);byId('next').onclick=()=>move((pendingSeek??index)+1);
seek.oninput=queueSeek;
seek.onchange=()=>{activateFullAudio();move(Number(seek.value));syncAudio();};
viewClock.onchange=()=>{stop();render();syncAudio();};
full.onchange=render;overlay.onchange=renderOverlay;comparisonMode.onchange=renderOverlay;listen.onchange=()=>{activateFullAudio();syncAudio();};
direction.onchange=()=>{
  updatePlayControls();
  activateFullAudio();
  finishStall();
  heldAtFrontier=false;
  travel=index===lastFrame()?-1:1;
  syncAudio();
};
speed.onchange=()=>{byId('custom-speed-control').hidden=speed.value!=='custom';syncAudio();};
customSpeed.onchange=()=>{
  const value=Number(customSpeed.value);
  if(!Number.isFinite(value)||value<.25||value>2){customSpeed.value=String(customRate);return;}
  customRate=value;
  syncAudio();
};
for(const column of columns)for(const row of column.frames)if(row.image){
  row.image.onload=row.image.onerror=()=>{
    // A prefetched neighbour finishing its load need not redraw every lane.
    if(!playing||alignedView()||overlay.value||column.frames[index]===row)render();
  };
}
if(referenceImage){referenceImage.onload=render;referenceImage.onerror=render;}
updatePlayControls();syncAudio();renderLoop();render();
if(awaitingTail)opening.textContent='可先看已核验的开头。后续补齐时在本窗口继续。';
let decodingTail=false, queuedTail;
function receiveTail(update){
  if(!awaitingTail)return;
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
      ((update.more||length>openingLength)&&(candidates.some(lane=>lane.audioSrc)||update.lanes.some(lane=>lane.audioSrc)))||
      update.lanes.some(lane=>lane.frames.length!==additional||
        lane.frames.some((row,i)=>row.frameIndex!==boundary+i+1||!row.src))){
    failTail();return;
  }
  decodingTail=true;
  const rows=update.lanes.map(lane=>lane.frames.map(row=>({...row,image:new Image(),appended:true})));
  const remaining=Array(additional).fill(columns.length);
  const wholeTail=candidates.some(lane=>lane.follow||lane.audioSrc)||update.lanes.some(lane=>lane.audioSrc);
  let published=0;
  function publishReady(){
    let end=published;
    while(remaining[end]===0)end++;
    // Audio and tracked crops switch as a full interval. Only plain silent
    // comparisons may advance through a partially decoded packet.
    if(end===published||(wholeTail&&end<additional))return;
    decodingTail=end<additional;
    awaitingTail=decodingTail||update.more===true;
    for(const [i,column] of columns.entries()){
      const ready=rows[i].slice(published,end);
      for(const row of ready)row.image.onload=row.image.onerror=render;
      column.frames.push(...ready);
    }
    if(!awaitingTail){
      tailAudio=update.lanes;
      metrics.fullReadyAtMs=performance.now();
      if(!playing||index>=openingLength)preferFullAudio=true;
    }
    const oldLength=length;
    length+=end-published;published=end;seek.max=String(length-1);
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
      if(!row.image.naturalWidth||!row.image.naturalHeight){invalidImage();return;}
      row.image.onload=null;
      if(--remaining[position]===0)publishReady();
    };
    row.image.onerror=invalidImage;
    row.image.src=row.src;
  }
}
if(awaitingTail)globalThis.rehearsalPlayback.onTail(receiveTail);
</script></html>`;
}
