import { hash, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { ProjectSchema } from '../../src/domain';
import { buildProject } from '../unit/domain/testProject';
import { setEffectMarker } from '../../src/domain/services/EffectCueService';
import { AudioClipService } from '../../src/domain/services/AudioClipService';
import { planEventSound } from '../../src/domain/services/EventSoundService';
import { recordPartSourceEvidence } from '../../src/domain/services/PartSourceEvidenceService';
import { createFlaSymbolBrowser } from '../../src/main/ipc/fla-symbol-browser';
import { FFmpegAdapter } from '../../src/main/services/FFmpegAdapter';
import { searchRecordings } from '../../src/renderer/features/assets/recordingSearch';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { FlaLibraryOperationSchema, FlaLibraryResultSchema } from '../../src/shared/fla-library-api';
import { readAuditionPcm } from '../../src/shared/audio-recording-window';

function sound(ms:number, hit = ms+1) {
  const bytes=Buffer.alloc(44+ms*48);
  bytes.write('RIFF');bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);
  bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(24000,24);bytes.writeUInt32LE(48000,28);
  bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(bytes.length-44,40);
  for (let i=0;i<24000 && i+24*hit<ms*24;i++)
    bytes.writeInt16LE(Math.round(18000*Math.exp(-i/4200)*(i%15<7 ? -1 : 1)),44+hit*48+i*2);
  return bytes;
}
const ffmpegPath = process.env.PANDA_TEST_FFMPEG ??
  (process.platform === 'win32' ? path.resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe') : 'ffmpeg');
const media = new FFmpegAdapter({ ffmpegPath, ffprobePath: process.platform === 'win32'
  ? path.resolve('node_modules/@ffprobe-installer/win32-x64/ffprobe.exe') : 'ffprobe' });

it('finds the selected mid-recording impact past page 1 and retains the actual interval, pin and gaps', async () => {
  const root=await realpath(await mkdtemp(path.join(tmpdir(),'sound-window-')));
  const browser=createFlaSymbolBrowser(()=>undefined,undefined,undefined,{media});
  try {
    const recording=sound(42000,23400);
    for (let i=0;i<50;i++) await writeFile(path.join(root,'A'+i+'.wav'),sound(400));
    await writeFile(path.join(root,'Z碰桌.wav'),recording);
    const project=buildProject(), offsets:number[]=[];
    const report=await searchRecordings({project,projectRoot:root,dirty:false,revision:0},
      { trait:'impact',purpose:'碰桌',assetIds:[] }, {read:async()=>new Float32Array(0),live:()=>true,library:{
        search:'',invoke:async op=>{
          if (op.kind==='media') offsets.push(op.offset!);
          return FlaLibraryResultSchema.parse(await browser.read(root,FlaLibraryOperationSchema.parse(op)));
        }
      }});
    expect(offsets).toEqual([0,48]);
    expect(report.checked).toHaveLength(51);
    expect(report.matches).toMatchObject([{ sourceMs:23400,range:{startMs:22900,endMs:24900},
      version:expect.stringContaining(hash('sha256',recording)) }]);
    expect(report.checked.at(-1)).toMatchObject({permission:'preview',checkedMs:42000});
    expect(report.matches[0]).not.toHaveProperty('audioBase64');
  } finally { browser.close();await rm(root,{recursive:true,force:true}); }
},30000);

it('keeps restricted and unread sources out, pins reference and preserves lead and tail over one history edit', async () => {
  const base=buildProject(), shotId=base.shots[0]!.id;
  const assets=Array.from({length:15},(_,i)=>({id:randomUUID(),name:'录音'+i,kind:'audio' as const,usage:'sfx' as const,
    relativePath:'assets/'+i+'.wav',mimeType:'audio/wav',keywords:['碰桌'],durationMs:12000,sha256:hash('sha256',String(i))}));
  const active=assets[13]!, denied=assets[2]!, ref=assets[0]!;
  const setup=ProjectSchema.parse({...base,assets:[...base.assets,...assets],shots:base.shots.map((shot,i)=>i?shot:{...shot,durationMs:6500})});
  const {project,marker}=setEffectMarker(setup,shotId,{name:'碗碰桌',timeMs:3000});
  const restricted=recordPartSourceEvidence(project,denied.id,denied.sha256,{use:'project-use',decision:'restricted',basis:'已撤回'});
  const before={project:restricted,projectRoot:'P:/sample',revision:0,dirty:false};
  const read:string[]=[];
  const report=await searchRecordings(before,{purpose:'碰桌',trait:'impact',assetIds:assets.map(a=>a.id),
    reference:{assetId:ref.id,version:ref.sha256,range:{startMs:500,endMs:2500}}},{live:()=>true,read:async asset=>{
      read.push(asset.id);
      if (asset.id===assets[4]!.id) throw Error('离线');
      return readAuditionPcm(sound(12000,asset.id===active.id?6100:asset.id===ref.id?1000:13000))!;
    }});
  expect(report.complete).toBe(false);
  expect(read).not.toContain(denied.id);
  expect(report.matches).toMatchObject([{version:active.sha256,sourceMs:6100,range:{startMs:5600,endMs:7600}}]);
  const input={assetId:active.id,version:active.sha256,target:{kind:'marker' as const,id:marker.id},offsetMs:0,
    sourceMs:6100,range:report.matches[0]!.range,mode:'follow' as const};
  const plan=planEventSound(restricted,shotId,input);
  expect(plan.receipt).toMatchObject({startMs:2500,endMs:4500,impactMs:3000});
  expect(planEventSound(restricted,shotId,{...input,offsetMs:83}).receipt.startMs).toBe(2583);
  expect(planEventSound(restricted,shotId,{...input,sourceMs:5600}).receipt.startMs).toBe(3000);
  expect(()=>planEventSound(restricted,shotId,{...input,version:ref.sha256})).toThrow(/版本/);
  expect(()=>planEventSound(restricted,shotId,{...input,assetId:denied.id,version:denied.sha256})).toThrow(/限制/);
  expect(()=>new AudioClipService().create(restricted,{shotId,role:'sfx',assetId:denied.id,startMs:0})).toThrow(/限制/);
  expect(()=>new AudioClipService().replaceSource(plan.project,{shotId,clipId:plan.receipt.clipId,assetId:denied.id})).toThrow(/限制/);
  expect(ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project))).shots[0]?.audioClips.at(-1)).toMatchObject({
    assetId:active.id,startMs:2500,endMs:4500,offsetMs:5600,syncPointSourceMs:6100});
  expect(plan.audition.variants[0]!.project).toBe(restricted);
  expect(plan.audition.window).toEqual({startMs:2100,endMs:4900});
  editorProjectStore.open(before.projectRoot,restricted);
  editorProjectStore.editProject(()=>plan.project,'采用碰桌声');
  editorProjectStore.undo();
  expect(editorProjectStore.getSnapshot()?.project.shots[0]?.audioClips).toEqual(restricted.shots[0]?.audioClips);
  editorProjectStore.redo();
  expect(editorProjectStore.getSnapshot()?.project.shots[0]?.audioClips.at(-1)?.offsetMs).toEqual(5600);
  editorProjectStore.clear();
});
