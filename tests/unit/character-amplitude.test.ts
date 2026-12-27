// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { ProjectSchema, frameTimeMs } from '../../src/domain';
import { animationCoreFixture } from '../helpers/animationCoreFixture';
import { planCharacterTransformAmplitude } from '../../src/domain/services/CharacterAmplitudeService';

it('refines root and selected independently authored part in one candidate, preserving endpoints and character definitions', () => {
  const { project, layerId } = animationCoreFixture();
  const shot = project.shots[0]!;
  const layer = shot.layers.find(row => row.id === layerId)!;
  const originalTrack = layer.shotMotion!.tracks[0]!;
  const keys = [0, 4, 8, 12, 16].map((frame, index) => ({timeMs:frameTimeMs(frame), value: [0,10,30,20,40][index]!, interpolationToNext:'linear' as const}));
  layer.shotMotion!.tracks = [{ ...originalTrack, keys }, { target: {kind:'layer',layerId}, property:'transform.offsetX', keys }];
  const valid = ProjectSchema.parse(project);
  const plan = planCharacterTransformAmplitude(valid, shot.id, layerId, { entries: [
    { target: originalTrack.target, property: 'transform.rotationDeg', expectedKeys: keys.slice(1,4), factor: 2 },
    { target: {kind:'layer',layerId}, property: 'transform.offsetX', expectedKeys: keys.slice(1,4), factor: 0.5 },
  ]});
  const tracks = plan.project.shots[0]!.layers.find(row => row.id === layerId)!.shotMotion!.tracks;
  expect(tracks.map(row => row.keys.map(key => key.value))).toEqual([[0,10,45,20,40],[0,10,22.5,20,40]]);
  expect(plan.project.characters).toEqual(valid.characters);
  expect(plan.project.shots[0]!.layers.filter(row=>row.id!==layerId)).toEqual(valid.shots[0]!.layers.filter(row=>row.id!==layerId));
  expect(valid.shots[0]!.layers.find(row=>row.id===layerId)!.shotMotion!.tracks[0]!.keys[2]!.value).toBe(30);
  expect(() => planCharacterTransformAmplitude(valid, shot.id, layerId, { entries: [{target:originalTrack.target, property:'transform.rotationDeg', expectedKeys:keys.slice(1,4).map((key,i)=>i===1?{...key,value:99}:key),factor:2}]})).toThrow();
});

import { randomUUID } from 'node:crypto';
import { act,createElement,useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { vi } from 'vitest';
import { AnimationCurvePanel } from '../../src/renderer/features/timeline/AnimationCurvePanel';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { DesktopAutomationRendererRequestSchema } from '../../src/shared/desktop-automation-api';
import { executeDesktopAutomation } from '../../src/renderer/shell/desktopAutomationCommands';

// #2278
it.each(['linear', 'ease-in-out'] as const)('native Character Agent and curve panel preview and apply two %s tracks with one Undo', async interpolationToNext => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const {project,layerId}=animationCoreFixture(), shot=project.shots[0]!, layer=shot.layers.find(row=>row.id===layerId)!;
  const originalTrack=layer.shotMotion!.tracks[0]!;
  const keys=[0,4,8,12,16].map((frame,i)=>({timeMs:frameTimeMs(frame),value:[0,10,30,20,40][i]!,interpolationToNext}));
  layer.shotMotion!.tracks=[{...originalTrack,keys},{target:{kind:'layer',layerId},property:'transform.offsetX',keys}];
  const valid=ProjectSchema.parse(project);
  editor.open('character-native.pandastage',valid);
  shotStore.select(shot.id); selectionStore.setSelectedLayerIds([layerId],layerId);
  const sessionId=randomUUID();
  const entries=layer.shotMotion!.tracks.map(track=>({target:track.target,property:track.property,expectedKeys:keys.slice(1,4),factor:2}));
  const run=(preview:boolean)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId:randomUUID(),sessionId,appVersion:'test',deadlineMs:Date.now()+5000,command:{name:'layer.keyframe',shotId:shot.id,layerId,
      session:{sessionId,projectId:valid.id,instanceId:editor.getProjectInstanceId()!},expectedRevision:editor.getSnapshot()!.revision,
      edit:{kind:'refine-character-amplitude',entries,preview}}
  }),()=>false);
  const host=document.body.appendChild(document.createElement('div')), root=createRoot(host), onDraft=vi.fn();
  const Harness=()=>{ const snapshot=useSyncExternalStore(editor.subscribe,editor.getSnapshot)!;
    const current=snapshot.project.shots[0]!;
    return createElement(AnimationCurvePanel,{snapshot,shot:current,layer:current.layers.find(row=>row.id===layerId)!,onDraft});
  };
  try {
    expect(run(true)).toMatchObject({ok:true}); expect(editor.getSnapshot()!.project).toEqual(valid);
    expect(run(false)).toMatchObject({ok:true}); const adopted=editor.getSnapshot()!.project;
    expect(adopted.shots[0]!.layers.find(row=>row.id===layerId)!.shotMotion!.tracks.map(track=>track.keys[2]!.value)).toEqual([45,45]);
    expect(editor.undo()).toBe(true);
    selectionStore.selectTimeItems(entries.flatMap(row=>row.expectedKeys.map(key=>({kind:'property-key' as const,layerId,target:row.target,property:row.property,timeMs:key.timeMs}))));
    await act(()=>root.render(createElement(Harness)));
    const details=host.querySelector<HTMLDetailsElement>('[data-testid="character-amplitude-controls"]')!;
    expect(details).toBeTruthy();
    await act(()=>{details.open=true;details.parentElement!.closest('details')!.open=true;details.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();});
    const input=details.querySelector<HTMLInputElement>('input:not([type=checkbox])')!;
    await act(()=>{input.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'2');input.dispatchEvent(new Event('input',{bubbles:true}));input.dispatchEvent(new Event('change',{bubbles:true}));input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));});
    const btn=(name:string)=>[...details.querySelectorAll('button')].find(row=>row.textContent===name)!;
    expect(btn('预览幅度').disabled).toBe(false);await act(()=>btn('预览幅度').click());
    expect(onDraft.mock.lastCall?.[0]?.project.shots).toEqual(adopted.shots);
    expect(editor.getSnapshot()!.project).toEqual(valid);
    await act(()=>btn('采纳幅度').click());
    expect(editor.getSnapshot()!.project.shots).toEqual(adopted.shots);
    expect(editor.history.getSnapshot().undoCount).toBe(1);expect(editor.undo()).toBe(true);
  } finally {await act(()=>root.unmount());host.remove();editor.clear();vi.unstubAllGlobals();}
});
