// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterActionSourceAmplitudeControls } from '../../src/renderer/features/timeline/CharacterActionSourceAmplitudeControls';
import { AnimationCurveDraftDispatch, AnimationCurveDraftOwnership, useExclusiveAnimationCurveDrafts } from '../../src/renderer/features/timeline/AnimationCurveDraft';
import { resolveCharacterActionInstanceEditForInput } from '../../src/domain/services/CharacterActionCopyService';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { arsenalRootBorrowFixture } from '../helpers/arsenalRootBorrowFixture';

it('previews exact native root and foot evidence in the existing private-action controls, then adopts one undo', async () => {
  const { f, sourceId, donorAction, duplicated, address, two } = arsenalRootBorrowFixture();
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    editor.open('root-borrow.pandastage',two.project);
    shotStore.select(f.shotId); selectionStore.select(f.layerId);
    const snapshot=editor.getSnapshot()!;
    const edit=resolveCharacterActionInstanceEditForInput(two.project,{shotId:f.shotId,layerId:f.layerId,timeMs:0,
      actionEdit:{actionId:duplicated.actionId,eventId:address.eventId,sourceTimeMs:0,localTimeMs:0}})!;
    const Harness=()=>{
      const {source,docked,publishSource,clearIfCurrent}=useExclusiveAnimationCurveDrafts();
      return createElement(AnimationCurveDraftDispatch.Provider,{value:publishSource},
        createElement(AnimationCurveDraftOwnership.Provider,{value:{current:source??docked,clearIfCurrent}},
          createElement(CharacterActionSourceAmplitudeControls,{snapshot,instanceId:editor.getProjectInstanceId(),shotId:f.shotId,edit,disabled:false})));
    };
    await act(()=>root.render(createElement(Harness)));
    const select=host.querySelector<HTMLSelectElement>('fieldset select')!;
    await act(()=>{select.value=sourceId+':'+donorAction.id;select.dispatchEvent(new Event('change',{bubbles:true}));});
    const button=(name:string)=>[...host.querySelectorAll('button')].find(row=>row.textContent===name)!;
    await act(()=>button('预览只借根位移').click());
    expect(host.textContent).toContain('已核对 12 帧双脚锁定与根位移（非物理重心）');
    expect(host.textContent).toContain('Y 0.00 → 20.00');
    expect(editor.getSnapshot()).toBe(snapshot);
    await act(()=>button('取消预览').click());
    expect(editor.getSnapshot()).toBe(snapshot);
    expect(button('采纳只借根位移')).toBeUndefined();
    await act(()=>button('预览只借根位移').click());
    await act(()=>button('采纳只借根位移').click());
    expect(editor.getSnapshot()!.project).not.toEqual(snapshot.project);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project).toEqual(snapshot.project);
  } finally {await act(()=>root.unmount());host.remove();editor.clear();vi.unstubAllGlobals();}
});
