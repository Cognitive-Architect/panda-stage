// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterService, LayerService, ProjectSchema, type ImageAsset } from '../../src/domain';
import { CharacterAppearanceSwapDialog, FormalAppearanceComparison } from '../../src/renderer/features/characters/CharacterAppearanceSwapDialog';
import { EditorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import type { CanvasStage } from '../../src/renderer/stage/CanvasStage';
import { buildBoneFixture, withBones } from '../helpers/boneTreeFixtures';
import { buildProject, IDS } from './domain/testProject';

type StageProps = ComponentProps<typeof CanvasStage>;
const observed = vi.hoisted(() => ({ frames: [] as StageProps[] }));
// Keep the real candidate planner and formal frame evaluator. Only the
// browser-dependent image decode and canvas completion receipt are controlled.
vi.mock('../../src/renderer/stage/CanvasStage', () => ({
  CanvasStage: (props: StageProps) => { observed.frames.push(props); return createElement('div'); },
}));
vi.mock('../../src/renderer/shell/productPreviewImages', () => ({
  useProductPreviewImages: (_root: string, _project: unknown, scope: { requiredAssetIds: string[] }) => ({
    status: 'ready', missingCount: 0, urls: Object.fromEntries(scope.requiredAssetIds.map(id => [id, 'blob:' + id])),
  }),
}));

it.each(['timeline-hidden','camera-outside','mask-only'] as const)('requires both exact formal frames before native adoption (%s), rejects stale draw receipts and errors', async firstFrame => {
  const base = buildBoneFixture(2);
  let project = ProjectSchema.parse({ ...base.project, assets: base.project.assets.map(asset => ({ ...asset, sha256: 'a'.repeat(64) })) });
  const owner = project.characters.find(row => row.id === base.characterId)!;
  if (owner.mode !== 'adaptive-parts') throw Error('Expected rig');
  const bone = { id: crypto.randomUUID(), parentBoneId: null, partId: owner.parts[0]!.partId,
    restLocal: { x: 0, y: 0, rotationDeg: 0 } };
  project = withBones(project, owner.id, [bone]);
  const sourceBody = { ...owner.parts[0]!, partId: crypto.randomUUID() };
  const hand = { ...sourceBody, partId: crypto.randomUUID(), source: { kind: 'manual' as const, sourceId: 'trial-hand' }, displayName: '补手', drawOrder: 1 };
  const donor = new CharacterService().createAdaptiveParts(project, { name: '来源', parts: [sourceBody, hand] });
  const donorId = donor.characters.at(-1)!.id;
  const donorRoot = { ...bone, id: crypto.randomUUID(), partId: sourceBody.partId };
  project = withBones(donor, donorId, [donorRoot, { id: crypto.randomUUID(), partId: hand.partId, parentBoneId: donorRoot.id,
    restLocal: { x: 150, y: 0, rotationDeg: 0 }, semanticSlot: 'hand.R' }]);
  const placed = new LayerService().createFromAdaptiveCharacter(project, IDS.shot, owner.id, { x: 900, y: 500 });
  const store = new EditorProjectStore();
  const revised = structuredClone(placed.project);
  const shot = revised.shots.find(row => row.id === IDS.shot)!;
  if(firstFrame==='timeline-hidden') {
    shot.layers.find(row => row.id === placed.layer.id)!.visible = false;
    shot.timelineEvents.push({id:crypto.randomUUID(), type:'visibility', layerId:placed.layer.id,
      startMs:1000,endMs:1000,visible:true,switchClock:'frame'});
  } else if (firstFrame === 'mask-only') {
    shot.layers.find(row => row.id === placed.layer.id)!.maskTargets = [IDS.layerChar];
  } else {
    // The actor remains visible in the formal Timeline but is far outside the
    // actual camera's viewport until the next authored camera key.
    shot.camera={mode:'manual',keys:[
      {timeMs:0,centerX:10_000,centerY:500,zoom:1,rotationDeg:0,interpolationToNext:'step'},
      {timeMs:1000,centerX:900,centerY:500,zoom:1,rotationDeg:0,interpolationToNext:'step'},
    ]};
  }
  store.open('/formal', ProjectSchema.parse(revised));
  const before = store.getSnapshot()!.project;
  const apply = vi.fn(async () => {});
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const stage = {} as Parameters<NonNullable<Extract<StageProps, { preferDirectCanvas?: false }>['onReady']>>[0];
  try {
    await act(async () => root.render(createElement(CharacterAppearanceSwapDialog, {
      snapshot: store.getSnapshot()!, character: before.characters.find(row => row.id === owner.id)!,
      thumbnails: {}, assets: before.assets.filter((row): row is ImageAsset => row.kind === 'image'),
      initialShotId: IDS.shot, initialLayerId: placed.layer.id, preferInstance: true, returnFocusTo: null,
      onThumbnailError: vi.fn(), onCancel: vi.fn(), onApply: apply,
    })));
    const dialog = document.querySelector('[data-testid=character-resource-swap-dialog]')!;
    const select = [...dialog.querySelectorAll('select')].find(row => [...row.options].some(opt => opt.value === 'local:' + donorId))!;
    await act(async () => { select.value = 'local:' + donorId; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const strict = [...dialog.querySelectorAll('label')].find(row => row.textContent?.includes('仅完整表演时换角'))!.querySelector<HTMLInputElement>('input')!;
    await act(async () => strict.click());
    const confirm = dialog.querySelector<HTMLButtonElement>('[data-testid=character-swap-confirm]')!;
    const current = () => {
      const frames = observed.frames.filter(row => row.drawMode === 'explicit-sync');
      return [frames.filter(row => row.project === before).at(-1)!, frames.filter(row => row.project !== before).at(-1)!] as const;
    };
    const [left, right] = current();
    expect(left.evaluatedShot.timeMs).toBe(right.evaluatedShot.timeMs);
    if(firstFrame==='camera-outside') {
      for(const side of [left,right]) {
        const actor=side.evaluatedShot.layers.find(layer=>layer.id===placed.layer.id)!;
        expect(actor.visible).toBe(true);
        expect(actor.opacity).toBeGreaterThan(0);
        expect(side.camera?.centerX).toBe(10_000);
        expect(Math.abs(side.camera!.centerX-actor.x)).toBeGreaterThan(before.width*3);
      }
    }
    if (firstFrame === 'mask-only') {
      expect([left, right].map(side => side.evaluatedShot.layers.find(row => row.id === placed.layer.id)?.coverageMask?.role))
        .toEqual(['mask-layer', 'mask-layer']);
    }
    expect(confirm.disabled).toBe(true);
    act(() => left.onReady?.(stage));
    expect(confirm.disabled).toBe(true);
    act(() => right.onReady?.(stage));
    expect(confirm.disabled).toBe(true);
    expect(dialog.textContent).toContain('目标演员可见帧');
    expect(apply).not.toHaveBeenCalled();
    expect(store.history.getSnapshot().undoCount).toBe(0);
    const slider = dialog.querySelector<HTMLInputElement>('[aria-label=正式画面对比帧]')!;
    const move = (value: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(slider, value);
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      slider.dispatchEvent(new Event('change', { bubbles: true }));
    };
    act(() => move(String(before.fps)));
    const [newLeft, newRight] = current();
    expect(newLeft.evaluatedShot.timeMs).toBeGreaterThan(left.evaluatedShot.timeMs);
    expect(newLeft.evaluatedShot.timeMs).toBe(newRight.evaluatedShot.timeMs);
    if(firstFrame==='camera-outside') {
      expect(newLeft.camera?.centerX).toBe(900);
      expect(newRight.camera?.centerX).toBe(900);
    }
    expect(newLeft.evaluatedShot.layers.some(row => row.id === placed.layer.id && row.visible && row.opacity > 0)).toBe(true);
    expect(newRight.evaluatedShot.layers.some(row => row.id === placed.layer.id && row.visible && row.opacity > 0)).toBe(true);
    expect(confirm.disabled).toBe(true);
    act(() => { left.onReady?.(stage); right.onReady?.(stage); });
    expect(confirm.disabled).toBe(true);
    act(() => { newLeft.onReady?.(stage); newRight.onReady?.(stage); });
    if (firstFrame === 'mask-only') {
      expect(confirm.disabled).toBe(true);
      expect(dialog.textContent).toContain('目标演员可见帧');
      act(() => confirm.click());
      expect(apply).not.toHaveBeenCalled();
      expect(store.history.getSnapshot().undoCount).toBe(0);
      return;
    }
    expect(confirm.disabled).toBe(false);
    act(() => newRight.onError?.(new Error('decode failed')));
    expect(confirm.disabled).toBe(true);
    act(() => confirm.click());
    expect(apply).not.toHaveBeenCalled();
    // New current sample may be checked after a failed sample.
    act(() => move(String(before.fps + 1)));
    const [nextLeft, nextRight] = current();
    act(() => { nextLeft.onReady?.(stage); nextRight.onReady?.(stage); });
    expect(confirm.disabled).toBe(false);
    await act(async () => confirm.click());
    expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requireCompletePerformance: true }), undefined);
  } finally {
    await act(async () => root.unmount());
    host.remove(); vi.unstubAllGlobals(); observed.frames.length = 0;
  }
});


it('rejects a rotated actor rectangle wholly outside the corner despite its bounding box overlapping the viewport', async () => {
  const source=buildProject();
  const before=ProjectSchema.parse({...source,
    assets:source.assets.map(asset=>asset.kind==='image' && (asset.id===IDS.assetChar || asset.id===IDS.assetChar2)
      ? {...asset,width:200,height:4,sha256:'a'.repeat(64)} : asset),
    shots:source.shots.map(shot=>({...shot,
      camera:{mode:'manual',keys:[
        {timeMs:0,centerX:source.width/2,centerY:source.height/2,zoom:1,rotationDeg:0,interpolationToNext:'step'},
        {timeMs:1000,centerX:-10,centerY:-10,zoom:1,rotationDeg:0,interpolationToNext:'step'},
      ]},
      layers:shot.layers.map(layer=>layer.id===IDS.layerChar
        ? {...layer,x:-10,y:-10,scaleX:1,scaleY:1,rotationDeg:-45} : layer),
    })),
  });
  const after=ProjectSchema.parse({...before,characters:before.characters.map(actor=>actor.id===IDS.character && actor.mode==='single-image'
    ? {...actor,baseAssetId:IDS.assetChar2,expressions:actor.expressions.map(expression=>({...expression,assetId:IDS.assetChar2}))} : actor)});
  const observation=vi.fn(), host=document.body.appendChild(document.createElement('div')), root=createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const stage={} as Parameters<NonNullable<Extract<StageProps,{preferDirectCanvas?:false}>['onReady']>>[0];
  const current=()=>[observed.frames.filter(row=>row.project===before).at(-1)!,observed.frames.filter(row=>row.project===after).at(-1)!] as const;
  try {
    await act(async()=>root.render(createElement(FormalAppearanceComparison,{before,after,root:'/formal',shotIds:[IDS.shot],
      initialShotId:IDS.shot,targetLayerIds:[IDS.layerChar],onObservation:observation})));
    const [left,right]=current();
    for(const side of [left,right]) {
      const actor=side.evaluatedShot.layers.find(row=>row.id===IDS.layerChar)!;
      expect(actor).toMatchObject({x:-10,y:-10,rotationDeg:-45,visible:true,scaleX:1,scaleY:1});
      expect(side.camera).toMatchObject({centerX:source.width/2,centerY:source.height/2,zoom:1});
      // Literal geometry for the authored 200x4 rectangle: its four corners
      // have max(x)>0 and max(y)>0, yet all lie in x+y<0 outside the viewport.
      const corners=[[-100,-2],[-100,2],[100,-2],[100,2]].map(([x,y])=>({
        x:-10+(x!+y!)/Math.SQRT2,y:-10+(y!-x!)/Math.SQRT2,
      }));
      expect(Math.max(...corners.map(row=>row.x))).toBeGreaterThan(0);
      expect(Math.max(...corners.map(row=>row.y))).toBeGreaterThan(0);
      expect(Math.max(...corners.map(row=>row.x+row.y))).toBeLessThan(0);
    }
    act(()=>{left.onReady?.(stage);right.onReady?.(stage);});
    expect(observation.mock.calls.at(-1)?.[0]).toBeUndefined();
    const slider=host.querySelector<HTMLInputElement>('[aria-label=正式画面对比帧]')!;
    act(()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(slider,String(before.fps));
      slider.dispatchEvent(new Event('input',{bubbles:true}));
      slider.dispatchEvent(new Event('change',{bubbles:true}));
    });
    const [newLeft,newRight]=current();
    expect(newLeft.camera).toMatchObject({centerX:-10,centerY:-10});
    expect(newRight.camera).toMatchObject({centerX:-10,centerY:-10});
    act(()=>{left.onReady?.(stage);right.onReady?.(stage);});
    expect(observation.mock.calls.at(-1)?.[0]).toBeUndefined();
    act(()=>newLeft.onReady?.(stage));
    expect(observation.mock.calls.at(-1)?.[0]).toBeUndefined();
    act(()=>newRight.onReady?.(stage));
    expect(observation.mock.calls.at(-1)?.[0]).toMatchObject({layerId:IDS.layerChar,shotId:IDS.shot,frame:before.fps});
  } finally {
    await act(async()=>root.unmount());host.remove();vi.unstubAllGlobals();observed.frames.length=0;
  }
});
