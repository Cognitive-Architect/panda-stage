// @vitest-environment happy-dom
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterService, LayerService, ProjectSchema, evaluateShotAtTime, resolveLayerVisualParts, type Project } from '../../src/domain';
import { addNativeGraphicNode, createBlankNativeGraphicDefinition } from '../../src/domain/services/NativeGraphicDefinitionService';
import { updateFlaGraphicStructureAuthoredTransform } from '../../src/domain/models/flaGraphicInstanceOverrides';
import { composeGraphicFaceExpression, graphicFaceAssemblyChoices } from '../../src/domain/services/GraphicFaceAssemblyService';
import { resolveCharacterFaceSource } from '../../src/domain/selectors/characterFaceSource';
import { EditorProjectStore, editorProjectStore, type EditorProjectSnapshot } from '../../src/renderer/stores/EditorProjectStore';
import { saveAndReopenProject } from '../helpers/saveAndReopenProject';
import { buildProject, IDS } from './domain/testProject';
import { GraphicFaceAssemblyPanel } from '../../src/renderer/features/characters/GraphicFaceAssemblyPanel';

vi.mock('../../src/renderer/features/characters/GraphicFacePicker',()=>({
  GraphicFacePreview:({label,onResult}:{label:string;onResult?:(snapshot:EditorProjectSnapshot,result:'ready')=>void})=>{
    useEffect(()=>{const current=editorProjectStore.getSnapshot();if(current&&onResult)onResult(current,'ready');},[onResult]);
    return createElement('div',{'aria-label':label});
  },
}));

function fixture() {
  const base = buildProject();
  const imageIds = Array.from({length: 7}, (_,index)=>`91000000-0000-4000-8000-${String(index).padStart(12,'0')}`);
  let project = ProjectSchema.parse({...base,assets:[...base.assets,...imageIds.map((id,i)=>({id,kind:'image',name:['左眼','右眼','左眉','右眉','嘴','饰品','新嘴'][i],relativePath:`face${i}.png`,mimeType:'image/png',width:20,height:10,usage:'character',keywords:[]}))]});
  const graphic=(name:string,ids:string[])=>{
    const blank=createBlankNativeGraphicDefinition(project,{name,width:200,height:120});project=blank.project;
    const addresses:string[][]=[];
    ids.forEach((assetId,index)=>{
      const result=addNativeGraphicNode(project,{animationId:blank.animationId,frameOrdinal:0,source:{kind:'media-asset',assetId}});
      addresses.push([...result.nodePath]);
      project=ProjectSchema.parse({...result.project,animations:result.project.animations.map(def=>def.id===blank.animationId && 'kind' in def && def.kind==='fla-graphic'?{...def,
        structure:updateFlaGraphicStructureAuthoredTransform(def.structure!,0,result.nodePath,{a:1,b:0,c:0,d:1,tx:10+index*20,ty:30})}:def)});
    });
    return {animationId:blank.animationId,firstFrame:0,addresses};
  };
  const first=graphic('原表情',imageIds.slice(0,6));
  const donor=graphic('新表情',[...imageIds.slice(0,4),imageIds[6]!,imageIds[5]!]);
  project=new CharacterService().createComposite(project,{name:'拼表情角色',bodyAssetId:IDS.assetChar,facePlacement:{offsetX:0,offsetY:-20,scale:1,flipX:false,rotationDeg:0},expressions:[
    {name:'原脸',visualSource:{kind:'fla-graphic',animationId:first.animationId,firstFrame:0}},
    {name:'参考脸',visualSource:{kind:'fla-graphic',animationId:donor.animationId,firstFrame:0}},
  ]});
  const actor=project.characters.at(-1)!;
  const oldExpression=actor.expressions![0]!, donorExpression=actor.expressions![1]!;
  const placed=new LayerService().createFromAsset(project,IDS.shot,{version:2,type:'character-expression',characterId:actor.id,expressionId:oldExpression.id,position:{x:500,y:450}});
  return {project:placed.project,actor,oldExpression,donorExpression,first,donor,imageIds,layerId:placed.layer.id};
}

function faceRows(project:Project,source:{animationId:string;firstFrame:number}) {
  return resolveCharacterFaceSource(project,{kind:'fla-graphic',...source}).flaGraphic!.layers!.flatMap(layer=>layer.nodes).map(node=>({assetId:node.source.type==='bitmap'?node.source.assetId:null,matrix:node.worldTransform}));
}

it('composes a named asymmetric face with native leaves, preserves the eyes and accessory on a mouth-only choice, and retains the old expression through Undo/reopen',async()=>{
  const f=fixture();
  const before=f.project;
  const choices=graphicFaceAssemblyChoices(before,f.actor.id,f.oldExpression.id);
  expect(choices?.leaves).toHaveLength(6);
  const input={characterId:f.actor.id,baseExpressionId:f.oldExpression.id,name:'左眼微眯',edits:[
    {targetNodeId:f.first.addresses[0]![0]!,strength:.5},
    {targetNodeId:f.first.addresses[4]![0]!,choice:{expressionId:f.donorExpression.id,nodeId:f.donor.addresses[4]![0]!},strength:1},
  ]};
  const editor=new EditorProjectStore();editor.open('/fixture',before);
  const candidate=composeGraphicFaceExpression(before,input);
  expect(editor.getSnapshot()!.project).toEqual(before);
  expect(candidate.project.assets).toEqual(before.assets);
  expect(candidate.project.shots).toEqual(before.shots);
  expect(candidate.project.animations.slice(0,before.animations.length)).toEqual(before.animations);
  const rows=faceRows(candidate.project,candidate.source),original=faceRows(before,f.first);
  expect(rows.map(row=>row.assetId)).toEqual([f.imageIds[0],f.imageIds[1],f.imageIds[2],f.imageIds[3],f.imageIds[6],f.imageIds[5]]);
  expect(rows[0]!.matrix).toEqual({...original[0]!.matrix,d:.5,ty:32.5});
  expect(rows.slice(1,4)).toEqual(original.slice(1,4));
  expect(rows[5]).toEqual(original[5]);
  expect(rows[4]!.matrix).toEqual(original[4]!.matrix);
  const saved=editor.editProject(()=>candidate.project,'保存拼合表情');
  expect(editor.undo()).toBe(true);
  expect(editor.getSnapshot()!.project.characters).toEqual(before.characters);
  expect(editor.redo()).toBe(true);
  const reopened=await saveAndReopenProject(saved);
  const actor=reopened.characters.find(row=>row.id===f.actor.id)!;
  expect(actor.expressions!.slice(0,2)).toEqual(f.actor.expressions);
  expect(faceRows(reopened,actor.expressions!.at(-1)!.visualSource!)).toEqual(rows);
  expect(reopened.shots).toEqual(before.shots);
  const placement=new LayerService().createFromAsset(reopened,IDS.shot,{version:2,type:'character-expression',characterId:actor.id,
    expressionId:actor.expressions!.at(-1)!.id,position:{x:800,y:540}});
  const posed=ProjectSchema.parse({...placement.project,shots:placement.project.shots.map(shot=>({...shot,layers:shot.layers.map(layer=>layer.id===placement.layer.id?{...layer,rotationDeg:25,scaleX:1.2}:layer)}))});
  const shot=posed.shots[0]!;
  const evaluated=evaluateShotAtTime(shot,0,posed);
  const visibleFace=(layerId:string)=>resolveLayerVisualParts(posed,shot,evaluated.layers.find(row=>row.id===layerId)!,0).parts.find(row=>row.flaGraphic)?.flaGraphic;
  expect(visibleFace(placement.layer.id)?.layers?.flatMap(layer=>layer.nodes).map(node=>node.source.type==='bitmap'?node.source.assetId:null)).toEqual(rows.map(row=>row.assetId));
  expect(visibleFace(f.layerId)?.layers?.flatMap(layer=>layer.nodes).map(node=>node.source.type==='bitmap'?node.source.assetId:null)).toEqual(original.map(row=>row.assetId));
  const malformed=structuredClone(input);malformed.edits.push({...malformed.edits[0]!});
  expect(()=>composeGraphicFaceExpression(before,malformed)).toThrow();
});


it('the expression panel stages and cancels a preview without saving, then commits the exact shown candidate once',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const f=fixture();editorProjectStore.open('/face',f.project);
  const before=editorProjectStore.getSnapshot()!.project;
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  const click=async(label:string)=>act(async()=>[...host.querySelectorAll('button')].find(row=>row.textContent===label)!.click());
  const choose=async(label:string,value:string)=>act(async()=>{const select=[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!.querySelector('select')!;select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));});
  const setName=async(name:string)=>act(async()=>{const field=host.querySelector<HTMLInputElement>('input:not([type])')!;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(field,name);field.dispatchEvent(new Event('input',{bubbles:true}));});
  async function draft(){
    await click('拼合左右表情');await choose('原表情',f.oldExpression.id);await choose('调整部件',f.first.addresses[4]![0]!);
    await choose('部件取自',f.donorExpression.id);await choose('参考部件',f.donor.addresses[4]![0]!);
    await click('加入部件调整');await setName('试新嘴');await click('试选拼合表情');
  }
  try{
    await act(async()=>root.render(createElement(GraphicFaceAssemblyPanel,{characterId:f.actor.id})));
    await draft();expect(host.querySelector('[aria-label="拼合候选"]')).toBeTruthy();
    expect(editorProjectStore.getSnapshot()!.project).toBe(before);
    await click('取消试选');expect(editorProjectStore.getSnapshot()!.project).toBe(before);
    await draft();
    await act(async()=>{editorProjectStore.editProject(project=>({...project,name:'其他并发编辑'}));});
    expect([...host.querySelectorAll('button')].some(row=>row.textContent==='保存为新表情')).toBe(false);
    expect(editorProjectStore.getSnapshot()!.project.animations).toEqual(before.animations);
    await click('取消试选');
    await draft();await click('保存为新表情');
    const current=editorProjectStore.getSnapshot()!.project;
    expect(current.animations).toHaveLength(before.animations.length+1);
    expect(current.characters.find(row=>row.id===f.actor.id)!.expressions?.at(-1)?.name).toBe('试新嘴');
    expect(current.shots).toEqual(before.shots);
    await act(async()=>{expect(editorProjectStore.undo()).toBe(true);});
    expect(editorProjectStore.getSnapshot()!.project.characters).toEqual(before.characters);
    expect(editorProjectStore.getSnapshot()!.project.animations).toEqual(before.animations);
  }finally{await act(async()=>root.unmount());host.remove();editorProjectStore.clear();vi.unstubAllGlobals();}
});
