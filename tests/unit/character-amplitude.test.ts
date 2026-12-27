// @vitest-environment happy-dom
import { expect, it } from 'vitest';
import { LayerService, ProjectSchema, evaluateShotAtTime, frameTimeMs, type Project } from '../../src/domain';
import { evaluatedLayerWorldMatrix } from '../../src/domain/layer-parent-space';
import { DEFAULT_PARTICLE_EMITTER } from '../../src/domain/models/particleEmitter';
import { orderedEffectDefaults } from '../../src/domain/models/layerEffectStack';
import { setAdjustmentLayer } from '../../src/domain/services/AdjustmentLayerService';
import { IDS } from './domain/testProject';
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

function confirmedFollowKey(result: ReturnType<typeof executeDesktopAutomation>) {
  if (!result.ok || typeof result.data.followKey !== 'string') throw Error('missing attachment confirmation');
  return result.data.followKey;
}

it('keeps explicit hand attachments until their authored release, with one confirmed edit', () => {
  const { project, layerId } = animationCoreFixture();
  const shot = project.shots[0]!, layer = shot.layers.find(row => row.id === layerId)!;
  const track = layer.shotMotion!.tracks[0]!;
  if (track.target.kind !== 'character-part') throw Error('fixture');
  const keys = [0, 2, 5, 9, 12].map((frame, i) => ({
    timeMs: frameTimeMs(frame), value: [0, -3, 13, 57, 77][i]!, interpolationToNext: 'linear' as const,
  }));
  track.keys = keys;
  const svc = new LayerService(), control = svc.createControl(project, shot.id);
  const outer = svc.createControl(control.project, shot.id);
  const nested = svc.setParent(outer.project, shot.id, control.layer.id, outer.layer.id, 0);
  const grouped = svc.setParent(nested, shot.id, layerId, control.layer.id, 0);
  const attached = svc.setParent(grouped, shot.id, IDS.layerAsset, layerId, 0,
    { kind: 'character-part', partId: track.target.partId });
  const release = (frame: number) => svc.setParentKey(attached, shot.id, IDS.layerAsset, frameTimeMs(frame), control.layer.id);
  const valid = release(15);
  const entries = [{ target: track.target, property: 'transform.rotationDeg' as const, expectedKeys: keys.slice(1, 4), factor: 0.5 }];
  const plan = (model: Project) => planCharacterTransformAmplitude(model, shot.id, layerId, { entries });
  const pose = (model: Project, frame: number) => evaluatedLayerWorldMatrix(evaluateShotAtTime(
    model.shots[0]!, frameTimeMs(frame), model).layers.find(row => row.id === IDS.layerAsset)!);
  const preview = plan(valid);
  expect(preview.followLayerIds).toEqual([IDS.layerAsset]);
  expect(pose(preview.project, 5)).not.toEqual(pose(valid, 5));
  for (const frame of [0, 2, 9, 14, 15, 16]) expect(pose(preview.project, frame)).toEqual(pose(valid, frame));
  expect(preview.project.shots[0]!.layers.filter(row => row.id !== layerId))
    .toEqual(valid.shots[0]!.layers.filter(row => row.id !== layerId));
  expect(() => plan(release(6))).toThrow();
  expect(plan(release(1)).followLayerIds).toEqual([]);
  const particles = structuredClone(valid);
  particles.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.particleEmitter = {
    ...DEFAULT_PARTICLE_EMITTER, space: 'world',
  };
  expect(() => plan(particles)).toThrow();
  const masked = (enabled: boolean) => setAdjustmentLayer(valid, shot.id, {
    adjustment: { enabled, scope: { kind: 'mask', maskLayerId: IDS.layerAsset, layerIds: [IDS.layerChar] } },
    effectStack: [{ id: randomUUID(), settings: orderedEffectDefaults.silhouette, enabled: true }],
  }).project;
  expect(() => plan(masked(true))).toThrow();
  expect(plan(masked(false)).followLayerIds).toEqual([IDS.layerAsset]);
  const locked = structuredClone(valid);
  locked.shots[0]!.layers.find(row => row.id === IDS.layerAsset)!.locked = true;
  expect(() => plan(locked)).toThrow();
  editor.open('linked-arm.pandastage', valid);
  const sessionId = randomUUID();
  const run = (preview: boolean, followKey?: string, factor = 0.5) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000,
    command: { name: 'layer.keyframe', shotId: shot.id, layerId, expectedRevision: editor.getSnapshot()!.revision,
      session: { sessionId, projectId: valid.id, instanceId: editor.getProjectInstanceId()! },
      edit: { kind: 'refine-character-amplitude', entries: [{ ...entries[0]!, factor }], preview, followKey } },
  }), () => false);
  try {
    const result = run(true);
    expect(result).toMatchObject({ ok: true, data: { followLayerIds: [IDS.layerAsset], followKey: expect.any(String) } });
    const key = confirmedFollowKey(result);
    expect(run(false)).toMatchObject({ ok: false });
    expect(run(false, key, 2)).toMatchObject({ ok: false });
    const afterMoving = (changedLayerId: string) => executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
      requestId: randomUUID(), sessionId, appVersion: 'test', deadlineMs: Date.now() + 5000,
      command: { name: 'batch', expectedRevision: editor.getSnapshot()!.revision,
        session: { sessionId, projectId: valid.id, instanceId: editor.getProjectInstanceId()! },
        operations: [
          { name: 'layer.keyframe', shotId: shot.id, layerId: changedLayerId,
            edit: { kind: 'upsert', timeMs: 208, values: { 'transform.offsetX': 45 } } },
          { name: 'layer.keyframe', shotId: shot.id, layerId,
            edit: { kind: 'refine-character-amplitude', entries, followKey: key } },
        ] },
    }), () => false);
    for (const id of [IDS.layerAsset, outer.layer.id]) {
      expect(afterMoving(id)).toMatchObject({ ok: false, message: expect.stringContaining('挂件') });
    }
    expect(editor.getSnapshot()!.project).toEqual(valid);
    editor.open('linked-arm.pandastage', valid);
    expect(run(false, key)).toMatchObject({ ok: false });
    expect(run(false, confirmedFollowKey(run(true)))).toMatchObject({ ok: true });
    expect(editor.getSnapshot()!.project).toEqual(preview.project);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(valid);
  } finally { editor.clear(); }
  const trail = structuredClone(valid);
  trail.shots[0]!.layers.find(row => row.id === layerId)!.effectStack = [{
    id: randomUUID(), enabled: true, settings: orderedEffectDefaults.afterimage,
  }];
  expect(() => plan(trail)).toThrow(/残影/);
});

// #2278
it.each([['linear', false], ['ease-in-out', false], ['linear', true]] as const)(
  'native Character Agent and curve panel apply two %s tracks with one Undo, attached %s', async (interpolationToNext, attached) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const {project,layerId}=animationCoreFixture(), shot=project.shots[0]!, layer=shot.layers.find(row=>row.id===layerId)!;
  const originalTrack=layer.shotMotion!.tracks[0]!;
  const keys=[0,4,8,12,16].map((frame,i)=>({timeMs:frameTimeMs(frame),value:[0,10,30,20,40][i]!,interpolationToNext}));
  if (originalTrack.target.kind !== 'character-part') throw Error('fixture');
  layer.shotMotion!.tracks=[{...originalTrack,keys},{target:attached?originalTrack.target:{kind:'layer',layerId},property:'transform.offsetX',keys}];
  const valid=attached ? new LayerService().setParent(project, shot.id, IDS.layerAsset, layerId, 0,
    {kind:'character-part', partId:originalTrack.target.partId}) : ProjectSchema.parse(project);
  editor.open('character-native.pandastage',valid);
  shotStore.select(shot.id); selectionStore.setSelectedLayerIds([layerId],layerId);
  const sessionId=randomUUID();
  const entries=layer.shotMotion!.tracks.map(track=>({target:track.target,property:track.property,expectedKeys:keys.slice(1,4),factor:2}));
  const run=(preview:boolean,followKey?:string)=>executeDesktopAutomation(DesktopAutomationRendererRequestSchema.parse({
    requestId:randomUUID(),sessionId,appVersion:'test',deadlineMs:Date.now()+5000,command:{name:'layer.keyframe',shotId:shot.id,layerId,
      session:{sessionId,projectId:valid.id,instanceId:editor.getProjectInstanceId()!},expectedRevision:editor.getSnapshot()!.revision,
      edit:{kind:'refine-character-amplitude',entries,preview,followKey}}
  }),()=>false);
  const host=document.body.appendChild(document.createElement('div')), root=createRoot(host), onDraft=vi.fn();
  const Harness=()=>{ const snapshot=useSyncExternalStore(editor.subscribe,editor.getSnapshot)!;
    const current=snapshot.project.shots[0]!;
    return createElement(AnimationCurvePanel,{snapshot,shot:current,layer:current.layers.find(row=>row.id===layerId)!,onDraft});
  };
  try {
    const result=run(true);
    expect(result).toMatchObject({ok:true}); expect(editor.getSnapshot()!.project).toEqual(valid);
    expect(run(false,attached?confirmedFollowKey(result):undefined)).toMatchObject({ok:true}); const adopted=editor.getSnapshot()!.project;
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
    await act(()=>btn(attached?'连同 1 个挂件采纳':'采纳幅度').click());
    expect(editor.getSnapshot()!.project.shots).toEqual(adopted.shots);
    expect(editor.history.getSnapshot().undoCount).toBe(1);expect(editor.undo()).toBe(true);
  } finally {await act(()=>root.unmount());host.remove();editor.clear();vi.unstubAllGlobals();}
});
