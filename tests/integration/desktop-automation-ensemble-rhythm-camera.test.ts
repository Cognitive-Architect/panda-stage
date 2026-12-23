// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Project } from '../../src/domain';

// Integration config normally uses Node. Initialize the same headless Paper
// setup before loading the real GUI commands into this DOM-backed case.
await import('../helpers/paper-geometry-vitest-setup');
const { EnsembleRhythmRehearsalControls } = await import('../../src/renderer/shell/EnsembleRhythmRehearsalControls');
const { ProjectSchema } = await import('../../src/domain');
const { upsertCharacterActionEvent } = await import('../../src/domain/services/CharacterActionEventService');
const { bindEffectCue } = await import('../../src/domain/services/EffectCueService');
const { ProjectService } = await import('../../src/main/services/ProjectService');
const { executeDesktopAutomation } = await import('../../src/renderer/shell/desktopAutomationCommands');
const { editorProjectStore: editor } = await import('../../src/renderer/stores/EditorProjectStore');
const { DesktopAutomationRendererRequestSchema } = await import('../../src/shared/desktop-automation-api');
const { buildBoneFixture, adaptiveCharacterOf } = await import('../helpers/boneTreeFixtures');
const { buildProject } = await import('../unit/domain/testProject');

it('recomputes explicitly selected current camera key using the new actor geometry in both native rhythm variants', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'panda-rhythm-native-'));
  try {
    const files = new ProjectService(), sourceRoot = path.join(folder, 'old.pandastage'), targetRoot = path.join(folder, 'new.pandastage');
    const source = await files.create(sourceRoot, { name: '原戏' }), target = await files.create(targetRoot, { name: '新戏' });
    await files.save(sourceRoot, { ...buildProject(), id: source.project.id });
    const sourceBytes = await readFile(path.join(sourceRoot, 'project.json'));
    const { project: rig, characterId, layerId, partIds, shotId } = buildBoneFixture(2);
    const actor = adaptiveCharacterOf(rig, characterId), actionId = randomUUID(), dialogueId = randomUUID();
    const wave = randomUUID(), voice = randomUUID(), follow = randomUUID(), fixed = randomUUID(), anchorSound = randomUUID();
    const recipeId = randomUUID(), marker = randomUUID();
    const wav = Buffer.alloc(44 + 48000 * 5 * 2);
    wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
    wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22); wav.writeUInt32LE(48000,24);
    wav.writeUInt32LE(96000,28); wav.writeUInt16LE(2,32); wav.writeUInt16LE(16,34); wav.write('data',36);
    wav.writeUInt32LE(wav.length-44,40);
    for(let offset=44;offset<wav.length;offset+=2) wav.writeInt16LE(Math.round(1000*Math.sin((offset-44)/96)),offset);
    await writeFile(path.join(targetRoot,'assets','new.wav'),wav);
    const tracks = [{ partId: partIds[0]!, property: 'transform.offsetX', keys: [{ timeMs: 0, value: 0, interpolationToNext: 'linear' },
      { timeMs: 1000, value: 400, interpolationToNext: 'linear' }] }];
    const project = ProjectSchema.parse({ ...rig, id: target.project.id,
      characters: rig.characters.map(row => row.id === characterId ? { ...actor, actions: [{ id: actionId, name: '新演员手修反应', kind: 'layered', tracks }] } : row),
      assets: [...rig.assets, { id: wave, kind: 'audio', name: '新声', relativePath: 'assets/new.wav', mimeType: 'audio/wav', durationMs: 5000, sha256:createHash('sha256').update(wav).digest('hex') }],
      actionRecipes: [{ id: recipeId, name: '已选原节拍', steps: [], ensemble: { roles: [{ id:'lead', label:'主角', kind:'actor' },{id:'partner',label:'同伴',kind:'actor'}],
        markers: [{ id:'setup', label:'铺垫', offsetMs:0 }, { id:'reaction', label:'反应', offsetMs:1000 }],
        steps: [{ id:randomUUID(), slot:'lead', kind:'expression', preferredName:'原表情', offsetMs:1000, durationMs:200 }] } }],
      shots: rig.shots.map(shot => shot.id === shotId ? { ...shot, durationMs:5000, camera:{mode:'manual', keys:[
          {timeMs:0,centerX:500,centerY:300,zoom:1,rotationDeg:0,interpolationToNext:'linear'},
          {timeMs:2375,centerX:520,centerY:310,zoom:1.5,rotationDeg:17,interpolationToNext:'ease-in-out'},
          {timeMs:4000,centerX:600,centerY:400,zoom:1.2,rotationDeg:0,interpolationToNext:'linear'}]}, timelineMarkers:[{ id:marker, name:'固定接点', timeMs:500 },{id:randomUUID(),name:'已选原节拍 · 反应',timeMs:2250}],
        layers: shot.layers.map(layer => layer.id === layerId ? {...layer, scaleX:1.4, scaleY:1.4} : layer),
        dialogues:[{ id:dialogueId, text:'三秒半新对白', speakerType:'narrator', subtitleStyleId:shot.defaultSubtitleStyleId, startMs:500,endMs:4000,audioClipId:voice }],
        audioClips:[{ id:voice, assetId:wave, role:'dialogue', name:'新录音', startMs:500,endMs:4000,volume:1,offsetMs:0 },
          ...[{ id:follow, at:1000 },{ id:fixed, at:600 },{ id:anchorSound, at:500 }].map(({id,at}) => ({ id, assetId:wave, role:'sfx', name:'现有音效', startMs:at,endMs:at+120,offsetMs:0,volume:1 }))],
      } : shot),
    });
    const placed = upsertCharacterActionEvent(project, shotId, layerId, { actionId, startMs:1000,endMs:2000 });
    const event = placed.shots.find(row=>row.id===shotId)!.timelineEvents.find(row=>row.type==='character-action' && row.layerId===layerId)!;
    const anchor = bindEffectCue(placed,shotId,{ name:'原固定',driver:{kind:'marker',id:marker},layerIds:[],eventIds:[],audioClipIds:[anchorSound],lockedAudioClipIds:[anchorSound] });
    const moving = bindEffectCue(anchor.project,shotId,{ name:'新演员反应',driver:{kind:'event',id:event.id,edge:'start'},layerIds:[],eventIds:[],audioClipIds:[follow,fixed],lockedAudioClipIds:[fixed] });
    await files.save(targetRoot,moving.project);
    editor.open(targetRoot,(await files.openReadOnly(targetRoot)).project);
    const before=editor.getSnapshot()!, session={sessionId:randomUUID(),projectId:before.project.id,instanceId:editor.getProjectInstanceId()!};
    let preview:Project|undefined;
    const run=(action:unknown)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({sessionId:session.sessionId,requestId:randomUUID(),deadlineMs:Date.now()+5000,appVersion:'test',command:{name:'rehearsal',session,action}}), candidate=>{preview=candidate;return true;});
    const start={kind:'ensemble-rhythm-start',expectedRevision:before.revision,shotId,selection:{recipeId,targetDialogueId:dialogueId,sourceDurationMs:2000,
      markerIds:['setup','reaction'],lockedIntervals:[{fromMarkerId:'setup',toMarkerId:'reaction'}]},anchorCueId:anchor.cue.id,movingCueId:moving.cue.id,actorEventId:event.id, cameraFraming:{layerId,keyTimeMs:2375}};
    const begun=run(start);if(!begun.ok)throw Error(begun.message);
    expect(begun.data.limitations).toEqual([]);
    const candidates=begun.data.candidates as {id:string;version:number;label:string}[];
    expect(candidates).toHaveLength(3);
    expect(candidates.slice(1)).toEqual(expect.arrayContaining([expect.objectContaining({cameraFraming:expect.objectContaining({keyTimeMs:2375,layerId,coverage:'authored-geometry-center'})})]));
    const original=before.project.shots.find(row=>row.id===shotId)!;
    const { measureShotLayerWorldBounds } = await import('../../src/domain/layout/layerAlignDistribute');
    const { prepareShotCamera,resolveLayerCameraTransform } = await import('../../src/domain/shot-camera');
    const { konvaTransformToMatrix } = await import('../../src/domain/services/StagePickService');
    const { projectAffinePoint } = await import('../../src/shared/affine-matrix');
    const centers:number[]=[];
    for(const [index,row] of candidates.entries()){
      expect(run({kind:'preview',setId:begun.data.setId,candidateId:row.id,shotId,currentCandidate:{version:row.version,revision:before.revision}})).toMatchObject({ok:true});
      const shot=preview!.shots.find(row=>row.id===shotId)!;
      const at=[1000,2250,1500][index]!;
      expect(shot.timelineEvents.find(row=>row.id===event.id)).toMatchObject({startMs:at,endMs:at+1000,actionId});
      expect(shot.layers).toEqual(original.layers);expect(shot.dialogues).toEqual(original.dialogues);
      expect(shot.audioClips.filter(row=>row.id!==follow)).toEqual(original.audioClips.filter(row=>row.id!==follow));
      expect(shot.camera?.keys.filter(row=>row.timeMs!==2375)).toEqual(original.camera?.keys.filter(row=>row.timeMs!==2375));
      const key=shot.camera!.keys.find(row=>row.timeMs===2375)!;
      expect(key).toMatchObject({timeMs:2375,zoom:1.5,rotationDeg:17,interpolationToNext:'ease-in-out'});
      if(index===0){expect(shot.camera).toEqual(original.camera);continue;}
      centers.push(key.centerX);
      const measurement=measureShotLayerWorldBounds(preview!,shot,2375,[layerId]).measurements.get(layerId)!;
      const transform=resolveLayerCameraTransform(measurement.evaluated,prepareShotCamera(preview!,shot,'static')(2375),preview!.width,preview!.height)!;
      const actual=projectAffinePoint(konvaTransformToMatrix(transform),{x:measurement.worldBounds.centerX,y:measurement.worldBounds.centerY});
      expect(actual.x).toBeCloseTo(preview!.width/2,5);expect(actual.y).toBeCloseTo(preview!.height/2,5);
    }
    expect(Math.abs(centers[0]!-centers[1]!)).toBeGreaterThan(10);
    expect(editor.getSnapshot()).toBe(before);
    const selected=candidates[2]!;
    expect(run({kind:'confirm',setId:begun.data.setId,candidateId:selected.id,expectedRevision:before.revision,directorNote:'保帧距及本地构图'})).toMatchObject({ok:true,data:{changed:true}});
    await files.save(targetRoot,editor.getSnapshot()!.project);
    const reopened=(await files.openReadOnly(targetRoot)).project;
    expect(reopened.shots.find(row=>row.id===shotId)!.camera?.keys.find(row=>row.timeMs===2375)?.centerX).toBeCloseTo(centers[1]!,5);
    expect(await readFile(path.join(sourceRoot,'project.json'))).toEqual(sourceBytes);
    expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(before.project);
    const current=editor.getSnapshot()!;
    expect(run({...start, expectedRevision:current.revision,cameraFraming:{layerId,keyTimeMs:0}})).toMatchObject({ok:true,data:{
      candidates:[expect.objectContaining({label:'A · 保留新戏原版'})], limitations:[expect.stringContaining('不覆盖'),expect.stringContaining('不覆盖')]}});
    expect(run({...start, expectedRevision:current.revision,cameraFraming:{layerId,keyTimeMs:2000}})).toMatchObject({ok:false});
    expect(run({kind:'confirm',setId:begun.data.setId,candidateId:selected.id,expectedRevision:current.revision,directorNote:'过期构图'})).toMatchObject({ok:false,code:'REVISION_CONFLICT'});
    expect(editor.getSnapshot()).toBe(current);
    const host=document.createElement('div');document.body.append(host);const ui=createRoot(host);
    let pending:Promise<void>|undefined;
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
    try {
      const execute=async(action:unknown)=>{const reply=run(action);if(!reply.ok)throw Error(reply.message);return reply.data;};
      await act(()=>ui.render(createElement(EnsembleRhythmRehearsalControls,{project:current.project,shot:current.project.shots.find(row=>row.id===shotId)!,
        revision:current.revision,blocked:false,dispatch:task=>{pending=task(execute);},release:async id=>{await execute({kind:'release',setId:id});}})));
      const input=(label:string)=>[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!;
      const select=(label:string,value:string)=>act(()=>{const node=input(label).querySelector('select')!;node.value=value;
        node.dispatchEvent(new Event('change',{bubbles:true}));});
      select('已保存节奏配方',recipeId);select('新对白',dialogueId);select('原第一节拍','setup');select('原第二节拍','reaction');
      select('本镜固定第一接点',anchor.cue.id);select('新演员第二接点',moving.cue.id);
      select('重算本镜机位帧','2375');select('构图居中演员',layerId);
      const click=async(label:string,scope:ParentNode=host)=>act(async()=>{const button=[...scope.querySelectorAll('button')].find(row=>row.textContent===label)!;
        expect(button.disabled).toBe(false);button.click();await pending;});
      await click('建立原版／适配版／保帧距版');
      const choice=[...host.querySelectorAll('span')].find(row=>row.textContent==='C · 保留原相邻帧距')!.parentElement!;
      expect(choice.textContent).toContain('已核对演员几何中心');
      await click('原速带声回看',choice);
      expect(preview!.shots.find(row=>row.id===shotId)!.camera?.keys.find(row=>row.timeMs===2375)?.centerX).toBeCloseTo(centers[1]!,5);
      expect(editor.getSnapshot()).toBe(current);
      const note=input('采纳理由').querySelector('input')!;
      act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(note,'居中重算');note.dispatchEvent(new Event('input',{bubbles:true}));});
      await click('采纳此版',choice);
      expect(editor.getSnapshot()!.project.shots.find(row=>row.id===shotId)!.camera?.keys.find(row=>row.timeMs===2375)?.centerX).toBeCloseTo(centers[1]!,5);
      expect(editor.undo()).toBe(true);expect(editor.getSnapshot()!.project).toEqual(before.project);
    } finally {act(()=>ui.unmount());host.remove();vi.unstubAllGlobals();}

  } finally {editor.clear();await rm(folder,{recursive:true,force:true});}
});
