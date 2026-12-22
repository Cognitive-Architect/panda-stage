// @vitest-environment happy-dom
import { act,createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect,it,vi } from 'vitest';
import { ProjectSchema,type AdaptivePartsCharacter } from '../../src/domain';
import { editorialClock,editorialView } from '../../src/domain/selectors/editorialClock';
import { CharacterMotionMappingControl } from '../../src/renderer/features/properties/CharacterMotionMappingControl';
import { AnimationCurveDraftDispatch } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { buildLegPairFixture } from '../helpers/boneTreeFixtures';

it('requires an explicit repeated occurrence, previews it without writes, and accepts only that take in one History entry',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const f=buildLegPairFixture();
  const target=f.project.characters.find((row):row is AdaptivePartsCharacter=>row.id===f.characterId && row.mode==='adaptive-parts')!;
  const sourceId=crypto.randomUUID(),actionId=crypto.randomUUID(),otherActionId=crypto.randomUUID(),voiceId=crypto.randomUUID();
  const source:AdaptivePartsCharacter={...target,id:sourceId,name:'借动作源',defaultVoiceProfileId:voiceId,actions:[{
    id:actionId,name:'行走',kind:'layered',tracks:[{partId:f.partIds[0]!,property:'transform.rotationDeg',
      keys:[{timeMs:0,value:0,interpolationToNext:'linear'},{timeMs:500,value:30,interpolationToNext:'linear'}]}]},
    {id:otherActionId,name:'停步',kind:'layered',tracks:[{partId:f.partIds[0]!,property:'transform.rotationDeg',
      keys:[{timeMs:0,value:30,interpolationToNext:'linear'},{timeMs:500,value:0,interpolationToNext:'linear'}]}]}]};
  const sequenceId=crypto.randomUUID(),a=crypto.randomUUID(),b=crypto.randomUUID();
  const project=ProjectSchema.parse({...f.project,characters:[...f.project.characters,source],
    voiceProfiles:[...f.project.voiceProfiles,{...f.project.voiceProfiles[0]!,id:voiceId,characterId:sourceId}],
    editorialSequences:[{id:sequenceId,name:'作品',occurrences:[a,b].map(id=>({id,shotId:f.shotId,sourceInMs:0,sourceOutMs:1000}))}],activeEditorialSequenceId:sequenceId});
  editorProjectStore.open('D:/mapping-occurrence-test',project);
  const initial=editorProjectStore.getSnapshot()!;
  const shot=initial.project.shots.find(row=>row.id===f.shotId)!;
  const layer=shot.layers.find(row=>row.id===f.layerId)!;
  shotStore.select(shot.id);selectionStore.select(layer.id);timelineUiStore.seek(0,shot.durationMs);
  const preview=vi.fn();
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  const find=(label:string)=>[...host.querySelectorAll('button')].find(row=>row.textContent===label)!;
  const select=(element:HTMLSelectElement,value:string)=>act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value')!.set!.call(element,value);
    element.dispatchEvent(new Event('change',{bubbles:true}));
  });
  const render=async(key='same')=>{
    const snapshot=editorProjectStore.getSnapshot()!;
    const currentShot=snapshot.project.shots.find(row=>row.id===shot.id)!;
    const currentLayer=currentShot.layers.find(row=>row.id===layer.id)!;
    await act(async()=>root.render(createElement(AnimationCurveDraftDispatch.Provider,{value:preview},
      createElement(CharacterMotionMappingControl,{key,snapshot,shot:currentShot,layer:currentLayer,embedded:true}))));
  };
  const sourceCount=()=>editorProjectStore.getSnapshot()!.project.shots.find(row=>row.id===shot.id)!.timelineEvents
    .filter(row=>row.type==='character-action'&&row.layerId===layer.id).length;
  const counts=(value:typeof project)=>editorialClock(editorialView(value,sequenceId)).spans.map(span=>
    span.shot.timelineEvents.filter(row=>row.type==='character-action'&&row.layerId===layer.id).length);
  try{
    await render();
    await select(host.querySelector('select')!,`${sourceId}:${actionId}`);
    expect(find('预览映射').disabled).toBe(true);
    await select(host.querySelector('select[aria-label="试装范围"]')!,`${sequenceId}:${a}`);
    expect(find('预览映射').disabled).toBe(false);
    await act(async()=>find('预览映射').click());
    expect(preview).toHaveBeenLastCalledWith(expect.objectContaining({project:expect.objectContaining({shots:expect.any(Array)})}));
    expect(preview.mock.calls.at(-1)?.[0]?.project.shots[0].timelineEvents.some((row:{layerId:string})=>row.layerId===layer.id)).toBe(true);
    expect(counts(editorProjectStore.getSnapshot()!.project)).toEqual([0,0]);
    await act(async()=>find('仅采纳所选出场').click());
    expect(counts(editorProjectStore.getSnapshot()!.project)).toEqual([1,0]);
    expect(editorProjectStore.history.getSnapshot().undoCount).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(counts(editorProjectStore.getSnapshot()!.project)).toEqual([0,0]);
    // #2025/02: leave this very form open, with the explicit occurrence
    // selected and a live preview, then delete its entire sequence.
    await render();
    await act(async()=>find('预览映射').click());
    expect(preview.mock.calls.at(-1)?.[0]).not.toBeNull();
    await act(async()=>editorProjectStore.editProject(value=>ProjectSchema.parse({
      ...value,editorialSequences:undefined,activeEditorialSequenceId:undefined,
    }),'移除作品序列'));
    await render();
    expect(preview).toHaveBeenLastCalledWith(null);
    expect(find('仅采纳所选出场')).toBeUndefined();
    expect(find('预览映射').disabled).toBe(true);
    expect(host.textContent).toContain('所选出场已失效，请重新选择');
    await act(async()=>find('预览映射').click());
    expect(sourceCount()).toBe(0);
    expect(preview).toHaveBeenLastCalledWith(null);
    // #2026/19: changing the borrowed action (or remounting the tool) does
    // not change the still-invalid destination choice.
    for(const choice of ['',actionId,otherActionId,actionId]){
      await select(host.querySelector('select')!,choice ? `${sourceId}:${choice}` : '');
      if(!choice) continue;
      expect(find('预览映射').disabled).toBe(true);
      expect(host.textContent).toContain('所选出场已失效，请重新选择');
      await act(async()=>find('预览映射').click());
      expect(sourceCount()).toBe(0);
    }
    await render('remounted');
    await select(host.querySelector('select')!,`${sourceId}:${otherActionId}`);
    expect(find('预览映射').disabled).toBe(true);
    expect(sourceCount()).toBe(0);
    await select(host.querySelector('select[aria-label="试装范围"]')!,'source-shot');
    expect(find('预览映射').disabled).toBe(false);
    await act(async()=>find('预览映射').click());
    expect(sourceCount()).toBe(0);
    await act(async()=>find('应用到当前实例').click());
    expect(sourceCount()).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    expect(sourceCount()).toBe(0);
    // Fresh form on a genuinely unreferenced shot carries no stale choice.
    await render('fresh');
    await select(host.querySelector('select')!,`${sourceId}:${actionId}`);
    expect(find('预览映射').disabled).toBe(false);
    await act(async()=>find('预览映射').click());
    await act(async()=>find('应用到当前实例').click());
    expect(sourceCount()).toBe(1);
    expect(editorProjectStore.undo()).toBe(true);
    // A genuine new editor instance with the same project/shot/layer IDs
    // is not the stale destination of the previous editing session.
    await act(async()=>editorProjectStore.editProject(value=>ProjectSchema.parse({
      ...value,editorialSequences:project.editorialSequences,activeEditorialSequenceId:sequenceId,
    }),'恢复作品序列'));
    await render();
    await select(host.querySelector('select')!,`${sourceId}:${actionId}`);
    await select(host.querySelector('select[aria-label="试装范围"]')!,`${sequenceId}:${a}`);
    await act(async()=>editorProjectStore.editProject(value=>ProjectSchema.parse({
      ...value,editorialSequences:undefined,activeEditorialSequenceId:undefined,
    }),'移除作品序列'));
    await render();
    expect(find('预览映射').disabled).toBe(true);
    const unreferenced=editorProjectStore.getSnapshot()!.project;
    await act(async()=>editorProjectStore.open('D:/mapping-new-instance',unreferenced));
    await render();
    await select(host.querySelector('select')!,`${sourceId}:${actionId}`);
    expect(find('预览映射').disabled).toBe(false);
    expect(sourceCount()).toBe(0);
  }finally{
    await act(async()=>root.unmount());host.remove();editorProjectStore.clear();selectionStore.clear();vi.unstubAllGlobals();
  }
});
