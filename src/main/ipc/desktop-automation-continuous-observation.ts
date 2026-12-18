import { open } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import type { ExportObservationRegion } from '../../shared/desktop-frame-observation';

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

export async function writeContinuousComparison(directory: string, fps: number,
  candidates: readonly { label: string; frames: readonly Frame[]; audioPath?: string | null; audioError?: string }[],
  register: (file: string, identity: BigIntStats) => void,
  retryId?: string,
): Promise<string> {
  const relative = (file: string | null | undefined) =>
    file ? path.relative(directory, file).split(path.sep).map(encodeURIComponent).join('/') : null;
  const data = JSON.stringify(candidates.map(candidate => ({
    label: candidate.label, audioSrc: relative(candidate.audioPath), audioError: candidate.audioError,
    frames: candidate.frames.map(frame => ({
      frameIndex: frame.frameIndex,
      src: relative(frame.path),
      region: frame.region,
    })),
  }))).replaceAll('<', '\\u003c');
  const file = path.join(directory, retryId ? 'continuous-comparison-' + retryId + '.html' : 'continuous-comparison.html');
  const handle = await open(file, 'wx');
  try {
    await handle.writeFile(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src file:; media-src file:"><title>连续排练对照</title>
<style>
body{color:#eee;background:#171920;font:16px system-ui;margin:16px}header{display:flex;gap:.75rem;flex-wrap:wrap;align-items:center}
#lanes{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(200px,1fr))}section{min-width:0}canvas{max-width:100%;height:auto;background:#101115;display:block;margin-block:8px}canvas[hidden]{display:none}
button,select,input{font:inherit}h1,h2{font-size:1em}
</style><h1>连续排练对照</h1>
<header><button id="play" type="button">播放</button><button id="prev" type="button" aria-label="上一帧">−1</button>
<button id="next" type="button" aria-label="下一帧">+1</button>
<label>速度 <select id="speed"><option value="1">原速</option><option value=".5">半速</option><option value=".25">四分之一</option></select></label>
<label><input type="checkbox" id="loop">循环</label>
<label>同期声 <select id="listen"></select></label><span id="audio-status" role="status"></span><audio id="audio" preload="metadata"></audio>
<label>位置 <input id="seek" type="range" min="0" value="0"></label><output id="frame"></output>
<label><input type="checkbox" id="full">只看原景</label></header><main id="lanes"></main>
<script>
const candidates=${data}, fps=${fps};
const byId=id=>document.getElementById(id);
const lanes=byId('lanes'), play=byId('play'), seek=byId('seek'), full=byId('full');
const audio=byId('audio'), listen=byId('listen'), audioStatus=byId('audio-status');
const create=tag=>document.createElement(tag);
for(const [i,candidate] of candidates.entries()){
  const option=create('option');option.textContent=candidate.label;option.value=String(i);listen.append(option);
}
const columns=candidates.map(candidate=>{
  const section=create('section'), title=create('h2'), overall=create('canvas'), foot=create('canvas'), status=create('p');
  title.textContent=candidate.label; overall.setAttribute('aria-label','原景'); foot.setAttribute('aria-label','脚部');
  section.append(title,overall,foot,status); lanes.append(section);
  return {overall,foot,status,frames:candidate.frames.map(row=>{
    const image=row.src ? new Image() : null;
    return {...row,image};
  })};
});
const length=columns[0]?.frames.length??0;
seek.max=String(Math.max(0,length-1));
let index=0, playing=false, clock=0, start=0, scheduled=0;
function draw(canvas,img,box){
  const region=box||{x:0,y:0,width:img.naturalWidth,height:img.naturalHeight};
  canvas.width=region.width; canvas.height=region.height;
  canvas.getContext('2d').drawImage(img,region.x,region.y,region.width,region.height,0,0,region.width,region.height);
}
function render(){
  const frameIndex=columns[0]?.frames[index]?.frameIndex;
  seek.value=String(index); byId('frame').textContent=frameIndex===undefined?'—':'F'+frameIndex;
  for(const {overall,foot,status,frames} of columns){
    for(const [position,row] of frames.entries()){
      if(!row.image)continue;
      if(Math.abs(index-position)<=2 || (byId('loop').checked&&index>=length-2&&position<2)){
        if(!row.image.hasAttribute('src'))row.image.src=row.src;
      }else if(row.image.hasAttribute('src')) row.image.removeAttribute('src');
    }
    const row=frames[index], img=row?.image, available=!!img?.complete&&img.naturalWidth>0;
    overall.hidden=!available; foot.hidden=!available||!row.region||full.checked;
    status.textContent=available ? (row.region||full.checked?'':'未定位脚部，保留原景') : row?.src?'正在读取画格或画格不可用':'画格缺失';
    if(available){draw(overall,img,null);if(!foot.hidden)draw(foot,img,row.region);}
  }
}
function syncAudio(){
  const selected=candidates[Number(listen.value)];
  const src=selected?.audioSrc;
  audio.pause();
  if(!src){
    audio.removeAttribute('src');audio.load();
    audioStatus.textContent=selected?.audioError??'这版没有同期声';
    return;
  }
  audioStatus.textContent='';
  if(audio.getAttribute('src')!==src)audio.src=src;
  audio.playbackRate=Number(byId('speed').value);
  audio.currentTime=index/fps;
  if(playing)audio.play().catch(()=>{if(audio.getAttribute('src')===src&&playing)audioStatus.textContent='同期声无法播放';});
}
function stop(){playing=false;cancelAnimationFrame(scheduled);audio.pause();play.textContent='播放';}
function move(value){stop();index=Math.max(0,Math.min(length-1,value));render();}
function tick(now){
  if(!playing)return;
  const delta=Math.floor((now-clock)*fps/1000*Number(byId('speed').value));
  const offset=start+delta;
  if(offset>=length&&!byId('loop').checked){move(length-1);return;}
  const next=offset%length;
  if(next!==index){const wrapped=next<index;index=next;render();if(wrapped)syncAudio();}
  if(audio.getAttribute('src')&&!audio.paused&&Math.abs(audio.currentTime-index/fps)>.16)audio.currentTime=index/fps;
  scheduled=requestAnimationFrame(tick);
}
play.onclick=()=>{if(playing){stop();return;} if(!length)return; if(index===length-1)index=0;
  playing=true;start=index;clock=performance.now();play.textContent='暂停';render();syncAudio();scheduled=requestAnimationFrame(tick);
};
byId('prev').onclick=()=>move(index-1);byId('next').onclick=()=>move(index+1);seek.oninput=()=>move(Number(seek.value));
full.onchange=render;listen.onchange=syncAudio;byId('speed').onchange=()=>{start=index;clock=performance.now();syncAudio();};
for(const column of columns)for(const row of column.frames)if(row.image){row.image.onload=render;row.image.onerror=render;}
syncAudio();render();</script></html>`);
  } finally {
    try { register(file, await handle.stat({ bigint: true })); }
    finally { await handle.close(); }
  }
  return file;
}
