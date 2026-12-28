// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SeriesPerformanceSearchPanel } from '../../src/renderer/shell/SeriesPerformanceSearchPanel';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { frameTimeMs, CharacterService } from '../../src/domain';
import { adaptivePartsFixture } from '../helpers/adaptivePartsFixtures';
import { buildProject, IDS } from './domain/testProject';
import type { ProjectResourceImportSelection } from '../../src/shared/project-resource-import-api';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

it('keeps search text while invalidating displayed and unfinished observations on a permission change', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const invoke = vi.fn();
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: invoke } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const props = {
    editor: { projectRoot: '/example.pandastage', projectId: 'project', revision: 0, openInstanceId: 7, episodeId: 'target' },
    seriesId: 'series', episodeId: 'target', onSourceInvalidated: vi.fn(),
  };
  const mount = (permissionEpoch: number) =>
    act(async () => root.render(createElement(SeriesPerformanceSearchPanel, { ...props, permissionEpoch })));
  const found = { ok: true, data: { rows: [{
    sourceEpisodeId: 'source', episodeLabel: '原剧', projectId: 'source-project', resourceRecordId: 'action',
    purpose: '练习片段', reason: '理由', conditions: '室内', scope: 'series', status: 'verified',
    source: { actorName: '演员', layerName: '角色图层', shotName: '旧镜', actionName: '走路',
      startMs: 100, endMs: 700, identities: [], expressionEventCount: 0,
      context: { frameWindow: { startFrame: 3, endFrame: 15, fps: 24 }, manualCameraAtStart: { zoom: 1 }, authoredAudio: [{ name: '脚步' }],
        occurrence: { startMs: 100, endMs: 700, token: 'approved-example' } } },
  }], nextOffset: null, sourceOffset: 0, nextSourceOffset: null } };
  const submit = () => act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })));
  try {
    await mount(0);
    const field = container.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '练习');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    invoke.mockResolvedValueOnce(found);
    await submit();
    expect(container.textContent).toContain('音轨 脚步');
    expect(container.textContent).toContain('理由 · 适用条件：室内');
    const cameraReference = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="已认可摄影场景引用"]');
    expect(JSON.parse(cameraReference!.value)).toEqual({ seriesId: 'series', ...found.data.rows[0]!.source.context.occurrence });
    invoke.mockResolvedValueOnce({ ...found, data: { ...found.data, rows: found.data.rows.map(row => ({
      ...row, purpose: '', reason: '同一事实', conditions: ' 同一事实 ',
    })) } });
    await submit();
    expect(container.textContent?.match(/同一事实/gu)).toHaveLength(1);
    const still = deferred<{ ok: true; data: { png: string } }>();
    invoke.mockReturnValueOnce(still.promise);
    const readFrame = [...container.querySelectorAll('button')].find(row => row.textContent === '回看这次出镜首帧')!;
    await act(async () => readFrame.click());

    await mount(1);
    expect(container.textContent).not.toContain('音轨 脚步');
    expect(container.querySelector('textarea[aria-label="已认可摄影场景引用"]')).toBeNull();
    expect(field.value).toBe('练习');
    await act(async () => still.resolve({ ok: true, data: { png: 'data:image/png;base64,fixture' } }));
    expect(container.querySelector('img')).toBeNull();

    const search = deferred<typeof found>();
    invoke.mockReturnValueOnce(search.promise);
    await submit();
    await mount(2);
    await act(async () => search.resolve(found));
    expect(container.textContent).not.toContain('可核对');
    expect(field.value).toBe('练习');
    invoke.mockResolvedValueOnce(found);
    await submit();
    expect(container.textContent).toContain('可核对');

    const observeWindow = () => act(async () => [...container.querySelectorAll('button')]
      .find(row => row.textContent?.startsWith('核对获准起始连续画格'))!.click());
    const frames = (first: number, count: number) => Array.from({ length: count }, (_, i) =>
      ({ png: 'data:image/png;base64,fixture', shotTimeMs: frameTimeMs(first + i, 24) }));
    const receipt = (first: number, count: number, audio: object) => ({ ok: true, data: {
      frames: frames(first, count), sourceToken: 'approved-example', fps: 24, audio,
    } });
    invoke.mockResolvedValueOnce(receipt(3, 6, {
      status: 'retained-not-listened', wav: 'data:audio/wav;base64,fixture', startMs: 125, endMs: 375,
    }));
    await observeWindow();
    expect(container.querySelector('audio')?.getAttribute('src')).toBe('data:audio/wav;base64,fixture');
    expect(container.textContent).toContain('区间第 1–6 画格，共 13 格');
    const next = () => act(async () => [...container.querySelectorAll('button')]
      .find(row => row.textContent === '下一窗口')!.click());
    invoke.mockResolvedValueOnce(receipt(9, 6, { status: 'retained-not-listened' }));
    await next();
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ command: expect.objectContaining({
      occurrence: { startMs: 100, endMs: 700, token: 'approved-example' }, frameWindow: { startFrame: 9, count: 6 }, timeMs: 375,
    }) }));
    expect(container.querySelector('audio')).toBeNull();
    expect(container.textContent).toContain('本窗口未提供同期声，不是有声回放');
    expect(container.textContent).toContain('区间第 7–12 画格，共 13 格');
    invoke.mockResolvedValueOnce(receipt(15, 1, { status: 'not-rendered' }));
    await next();
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ command: expect.objectContaining({
      frameWindow: { startFrame: 15, count: 1 }, timeMs: 625,
    }) }));
    expect(container.textContent).toContain('区间第 13–13 画格，共 13 格');
    expect([...container.querySelectorAll('button')].find(row => row.textContent === '下一窗口')?.disabled).toBe(true);
    // Returning to an earlier window makes a fresh authorized request, never a cached reveal.
    invoke.mockResolvedValueOnce(receipt(9, 6, { status: 'not-rendered' }));
    await act(async () => [...container.querySelectorAll('button')].find(row => row.textContent === '上一窗口')!.click());
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ command: expect.objectContaining({
      frameWindow: { startFrame: 9, count: 6 },
    }) }));
    invoke.mockResolvedValueOnce({ ok: false, code: 'REVISION_CONFLICT', message: '认可已失效，请重新查找。' });
    await next();
    expect(container.textContent).not.toContain('区间第');
    expect(container.textContent).toContain('认可已失效，请重新查找。');
    expect(container.textContent).not.toContain('可核对');
    expect(container.textContent).not.toContain('音轨 脚步');
    expect(field.value).toBe('练习');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});


it('discards a prepared action when its receiver changes and submits only the newly confirmed character', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const service = new CharacterService();
  const first = service.createAdaptiveParts(buildProject(), { name: '甲', parts: adaptivePartsFixture(IDS.assetChar) });
  const project = service.createAdaptiveParts(first, { name: '乙', parts: adaptivePartsFixture(IDS.assetChar2) });
  const [a, b] = project.characters.slice(-2);
  if (a?.mode !== 'adaptive-parts' || b?.mode !== 'adaptive-parts') throw new Error('fixture');
  const prepared = (receiver: typeof a) => ({
    ok: true,
    data: {
      sourceToken: receiver.id,
      selection: { kind: 'character-action', id: IDS.animation,
        actionTarget: { characterId: receiver.id, partMap: { [a.parts[0]!.partId]: receiver.parts[0]!.partId } } } satisfies ProjectResourceImportSelection,
      sourceEpisode: '原剧', sourceSkinName: '旧衣', sourceRange: { startMs: 100, endMs: 200 },
      note: '仅借动作', shotId: IDS.shot, items: [{ supported: true }],
    },
  });
  const found = { ok: true, data: { rows: [{
    sourceEpisodeId: 'source', episodeLabel: '原剧', projectId: 'source-project', resourceRecordId: 'action',
    purpose: '练习片段', reason: '理由', conditions: '室内', scope: 'series', status: 'verified',
    source: { actorName: '演员', layerName: '角色图层', shotName: '旧镜', actionName: '走路',
      startMs: 100, endMs: 200, identities: [], expressionEventCount: 0,
      borrowOccurrence: { sourceEpisodeId: 'source', resourceRecordId: 'action', startMs: 100, endMs: 200 },
    },
  }], nextOffset: null, sourceOffset: 0, nextSourceOffset: null } };
  const invoke = vi.fn();
  const apply = vi.fn().mockResolvedValue({ ok: false, error: { code: 'PROJECT_RESOURCE_SELECTION_STALE', message: '来源许可已变化。' } });
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: invoke }, projectResourceImport: { apply } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const button = (label: string) => [...container.querySelectorAll('button')].find(row => row.textContent === label);
  const click = (label: string) => act(async () => button(label)!.click());
  const pick = (id: string) => act(async () => {
    const node = container.querySelector('select')!;
    node.value = id;
    node.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const scope = '/receiver-test.pandastage';
  editorProjectStore.open(scope, project);
  const before = editorProjectStore.getSnapshot()!;
  try {
    await act(async () => root.render(createElement(SeriesPerformanceSearchPanel, {
      editor: { projectRoot: scope, projectId: project.id, revision: before.revision, openInstanceId: editorProjectStore.getProjectInstanceId()!, episodeId: 'target' },
      seriesId: 'series', episodeId: 'target', permissionEpoch: 0, onSourceInvalidated: vi.fn(),
    })));
    const field = container.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, '练习');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    invoke.mockResolvedValueOnce(found);
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })));
    await pick(a.id);
    invoke.mockResolvedValueOnce(prepared(a));
    await click('仅借动作（保留现时衣服）');
    expect(button('确认只借动作')).toBeDefined();
    // A stale confirmation event in the same batch as the selection change
    // must not reach the formal import seam either.
    const oldConfirm=button('确认只借动作')!;
    await act(async () => {
      const node=container.querySelector('select')!;
      node.value=b.id;
      node.dispatchEvent(new Event('change', {bubbles:true}));
      oldConfirm.click();
    });
    expect(button('确认只借动作')).toBeUndefined();
    expect(apply).not.toHaveBeenCalled();
    expect(editorProjectStore.getSnapshot()).toBe(before);

    // A change delivered while the asynchronous preparation is pending
    // cannot revive that earlier candidate, even if the old receiver is reselected.
    await pick(a.id);
    const outstanding = deferred<ReturnType<typeof prepared>>();
    invoke.mockReturnValueOnce(outstanding.promise);
    await click('仅借动作（保留现时衣服）');
    await pick(b.id);
    await pick(a.id);
    await act(async () => outstanding.resolve(prepared(a)));
    expect(button('确认只借动作')).toBeUndefined();
    expect(apply).not.toHaveBeenCalled();

    await pick(b.id);
    // Reject a response whose prepared action identifies a different receiver.
    invoke.mockResolvedValueOnce(prepared(a));
    await click('仅借动作（保留现时衣服）');
    expect(button('确认只借动作')).toBeUndefined();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('接收角色已变化');

    invoke.mockResolvedValueOnce(prepared(b));
    await click('仅借动作（保留现时衣服）');
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({ command: expect.objectContaining({ currentCharacterId: b.id }) }));
    await click('确认只借动作');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenLastCalledWith(expect.objectContaining({ sourceToken: b.id, resources: [prepared(b).data.selection] }));
    expect(editorProjectStore.getSnapshot()).toBe(before);

    // A negative result is opt-in and can prepare only the explicit new-use action.
    await act(async () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    const negativeFound={...found,data:{...found.data,rows:found.data.rows.map(row=>({...row,
      performanceUsage:'counterexample',reason:'走得像机器人',source:{...row.source,
        borrowOccurrence:{...row.source.borrowOccurrence,performanceUsage:'counterexample'},
        dialogueEvidence:[{text:'旧台词',startMs:100,endMs:200}]}}))}};
    invoke.mockResolvedValueOnce(negativeFound);
    await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })));
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({command:expect.objectContaining({performanceUsage:'counterexample'})}));
    expect(container.textContent).toContain('原否决保留');
    expect(container.textContent).toContain('旧台词');
    expect(button('借这段旧造型和动作拍回忆')).toBeUndefined();
    expect(button('仅借动作（保留现时衣服）')?.disabled).toBe(true);
    const intent=[...container.querySelectorAll('label')].find(label=>label.textContent?.includes('本次借用的新用途'))!.querySelector('input')!;
    await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(intent,'机器人戏');
      intent.dispatchEvent(new Event('input',{bubbles:true}));});
    expect(button('仅借动作（保留现时衣服）')?.disabled).toBe(false);
    invoke.mockResolvedValueOnce(prepared(b));
    await click('仅借动作（保留现时衣服）');
    expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({command:expect.objectContaining({
      currentCharacterId:b.id,counterexampleIntent:'机器人戏',occurrence:expect.objectContaining({performanceUsage:'counterexample'})})}));
    expect(editorProjectStore.getSnapshot()).toBe(before);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});


it('prepares one authorized original-speed clip across bounded native windows, refusing incomplete or revoked evidence', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const invoke = vi.fn();
  vi.stubGlobal('pandaStage', { project: { seriesPerformance: invoke } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const props = {
    editor: { projectRoot: '/example.pandastage', projectId: 'project', revision: 0, openInstanceId: 7, episodeId: 'target' },
    seriesId: 'series', episodeId: 'target', onSourceInvalidated: vi.fn(),
  };
  const mount = (permissionEpoch: number) => act(async () => root.render(createElement(SeriesPerformanceSearchPanel, { ...props, permissionEpoch })));
  const range = { startFrame: 3, endFrame: 15, fps: 24 };
  const occurrence = { startMs: 100, endMs: 650, token: 'approved-counterexample', performanceUsage: 'counterexample' };
  const found = { ok: true, data: { rows: [{
    sourceEpisodeId: 'source', episodeLabel: '原剧', projectId: 'source-project', resourceRecordId: 'action',
    purpose: '练习片段', reason: '旧否决', conditions: '室内', scope: 'series', status: 'verified', performanceUsage: 'counterexample',
    source: { actorName: '演员', layerName: '角色图层', shotName: '旧镜', actionName: '走路',
      startMs: 100, endMs: 650, identities: [], expressionEventCount: 0,
      context: { frameWindow: range, manualCameraAtStart: { zoom: 1 }, authoredAudio: [{ name: '脚步' }], occurrence } },
  }], nextOffset: null, sourceOffset: 0, nextSourceOffset: null } };
  function wav(durationMs: number, value: number | ((sample: number) => number)) {
    const length = durationMs * 48 * 2, bytes = new Uint8Array(44 + length), view = new DataView(bytes.buffer);
    for (const [offset, label] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']] as const) {
      for (let i=0; i<label.length; i++) bytes[offset+i] = label.charCodeAt(i);
    }
    view.setUint32(4, 36+length, true); view.setUint32(16,16,true); view.setUint16(20,1,true); view.setUint16(22,1,true);
    view.setUint32(24,48000,true); view.setUint32(28,96000,true); view.setUint16(32,2,true); view.setUint16(34,16,true);
    view.setUint32(40,length,true);
    for (let i=44; i<bytes.length; i+=2) view.setInt16(i,typeof value === 'number' ? value : value((i-44)/2),true);
    return 'data:audio/wav;base64,' + Buffer.from(bytes).toString('base64');
  }
  const receipt = (start: number, count: number) => {
    const startMs=frameTimeMs(start,24), endMs=occurrence.endMs;
    return { ok:true, data:{ sourceToken: occurrence.token, fps:24, frames:Array.from({length:count},(_,i)=>({shotTimeMs:frameTimeMs(start+i,24),png:'data:image/png;base64,'+start+'-'+i})),
      audio:start===3 ? {status:'retained-not-listened',wav:wav(endMs-startMs,index=>index<12000?100:index<24000?200:300),startMs,endMs}
        : {status:'not-rendered'}} };
  };
  const button = (label: string) => [...container.querySelectorAll('button')].find(row => row.textContent === label);
  const click = (label: string) => act(async () => button(label)!.click());
  let joined: Blob | undefined;
  const blob = vi.spyOn(URL,'createObjectURL').mockImplementation(value => { joined = value as Blob; return 'blob:approved-clip'; });
  const revoke = vi.spyOn(URL,'revokeObjectURL').mockImplementation(() => undefined);
  const search = async () => { invoke.mockResolvedValueOnce(found); await act(async () => container.querySelector('form')!.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}))); };
  try {
    await mount(0);
    const input=container.querySelector('input')!;
    await act(async () => {Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'旧否决'); input.dispatchEvent(new Event('input',{bubbles:true}));});
    await search();
    invoke.mockResolvedValueOnce(receipt(3,6)).mockResolvedValueOnce(receipt(9,6)).mockResolvedValueOnce(receipt(15,1));
    await click('准备获准范围连续原速回看');
    expect(invoke.mock.calls.slice(-3).map(([arg])=>arg.command.frameWindow)).toEqual([{startFrame:3,count:6,sound:'approved-range'},{startFrame:9,count:6,sound:'none'},{startFrame:15,count:1,sound:'none'}]);
    expect(container.querySelector('audio')?.getAttribute('src')).toBe('blob:approved-clip');
    const pcm = Buffer.from(await joined!.arrayBuffer());
    expect(pcm.length).toBe(44+525*48*2);
    expect([pcm.readInt16LE(44), pcm.readInt16LE(44+250*48*2-2),pcm.readInt16LE(44+250*48*2),pcm.readInt16LE(44+500*48*2),pcm.readInt16LE(pcm.length-2)]).toEqual([100,100,200,300,300]);
    const last = invoke.mock.calls.at(-1)![0].command;
    const play = vi.spyOn(HTMLMediaElement.prototype,'play').mockResolvedValue(undefined);
    try {
      const pending = deferred<ReturnType<typeof receipt>>();
      invoke.mockReturnValueOnce(pending.promise);
      await click('原速播放');
      expect(play).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenLastCalledWith(expect.objectContaining({command:last}));
      await act(async()=>pending.resolve(receipt(15,1)));
      expect(play).toHaveBeenCalledTimes(1);
      // Cross the first window seam on the SAME audio element and clock.
      const audio=container.querySelector('audio')!;
      await act(async()=>{ audio.currentTime=.25; await new Promise(resolve=>setTimeout(resolve,30)); });
      expect(container.querySelector('section[aria-label="连续获准画格"] img')?.getAttribute('alt')).toBe('375ms');
      expect(container.querySelectorAll('audio')).toHaveLength(1);
    } finally { play.mockRestore(); }
    const failed = deferred<unknown>();
    invoke.mockResolvedValueOnce(receipt(3,6)).mockReturnValueOnce(failed.promise);
    await click('准备获准范围连续原速回看');
    expect(container.querySelector('audio')).toBeNull();
    await click('取消准备回看');
    await mount(1);
    await act(async()=>failed.resolve(receipt(9,6)));
    expect(container.querySelector('audio')).toBeNull();
    expect(revoke).toHaveBeenCalledWith('blob:approved-clip');
    await search();
    invoke.mockResolvedValueOnce(receipt(3,6)).mockResolvedValueOnce({ok:false,code:'REVISION_CONFLICT',message:'认可已失效'});
    await click('准备获准范围连续原速回看');
    expect(container.querySelector('audio')).toBeNull();
    expect(container.textContent).toContain('认可已失效');
    expect(props.onSourceInvalidated).toHaveBeenCalledTimes(1);
    // Withdrawal after all windows were prepared still refuses new playback.
    await search();
    invoke.mockResolvedValueOnce(receipt(3,6)).mockResolvedValueOnce(receipt(9,6)).mockResolvedValueOnce(receipt(15,1));
    await click('准备获准范围连续原速回看');
    const deniedPlay = vi.spyOn(HTMLMediaElement.prototype,'play').mockResolvedValue(undefined);
    try {
      invoke.mockResolvedValueOnce({ok:false,code:'REVISION_CONFLICT',message:'来源许可已变化'});
      await click('原速播放');
      expect(deniedPlay).not.toHaveBeenCalled();
      expect(container.querySelector('audio')).toBeNull();
      expect(container.textContent).toContain('来源许可已变化');
    } finally { deniedPlay.mockRestore(); }
  } finally {
    await act(async()=>root.unmount()); container.remove(); blob.mockRestore(); revoke.mockRestore(); vi.unstubAllGlobals();
  }
});
