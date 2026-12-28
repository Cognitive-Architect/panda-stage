// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorialRevealPanel } from '../../src/renderer/features/shots/EditorialRevealPanel';
import { GenesisScriptContext, type GenesisScriptActions } from '../../src/renderer/features/shots/GenesisScriptContext';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { saveEditorialReveal } from '../../src/domain/services/EditorialRevealService';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

it('opens exact native subtitle evidence in original-speed preview without editing the cut or source', async () => {
  const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID(), cueId = crypto.randomUUID(), clueId = crypto.randomUUID();
  const project = saveEditorialReveal(saveEditorialSequence(buildProject(), { id: sequenceId, name: '正片', occurrences: [
    { id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 },
  ], subtitleCues: [{ id: cueId, text: '修表铺账本', startMs: 250, endMs: 500 }] }), sequenceId, {
    id: clueId, name: '旧表揭晓', happens: { kind: 'frame', occurrenceId, shotId: IDS.shot, sourceTimeMs: 100 }, audienceTargetMs: 700,
    knowledge: [], reactions: [], evidence: [{ id: crypto.randomUUID(), at: { kind: 'sequence-subtitle', cueId }, note: '账本字幕', disposition: 'review' }],
  });
  editorProjectStore.open('reveal.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const preview = vi.fn(() => true), actions = { preview } as unknown as GenesisScriptActions;
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  try {
    await act(() => root.render(createElement(GenesisScriptContext.Provider, { value: actions },
      createElement(EditorialRevealPanel, { snapshot, sequenceId }))));
    const select = [...host.querySelectorAll('select')].find(row => [...row.options].some(option => option.value === clueId))!;
    await act(() => { select.value = clueId; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(host.textContent).toContain('字幕 有位置'); expect(host.textContent).toContain('旁白 未知');
    const evidence = [...host.querySelectorAll('li')].find(row => row.textContent?.includes('账本字幕'))!;
    expect(evidence.textContent).toContain('疑似泄底');
    await act(() => [...evidence.querySelectorAll('button')].find(row => row.textContent?.includes('跳到作品 250ms'))!.click());
    const call = preview.mock.calls[0] as unknown as Parameters<GenesisScriptActions['preview']>;
    expect(call[2]).toBe('project'); expect(call[3]?.startTimeMs).toBe(250);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); editorProjectStore.clear(); }
});

it('maps two explicit old-sequence clues to new-scene slots and previews, cancels and adopts only sound order', async () => {
  const source = buildProject();
  const asset = { id: crypto.randomUUID(), name:'效果', kind:'audio' as const, relativePath:'assets/effect.wav',mimeType:'audio/wav',durationMs:1000 };
  let project = { ...source, assets:[...source.assets,asset] };
  const make = (name:string, times:number[]) => {
    const id=crypto.randomUUID(),occurrenceId=crypto.randomUUID();
    const clues=times.map((time,i)=>({id:crypto.randomUUID(),name:name+i,time,clipId:crypto.randomUUID()}));
    project=saveEditorialSequence(project,{id,name,occurrences:[{id:occurrenceId,shotId:IDS.shot,sourceInMs:0,sourceOutMs:1000}],
      audioMix:{clips:clues.map(row=>({id:row.clipId,assetId:asset.id,name:row.name,bus:'effects',startMs:row.time,endMs:row.time+100,offsetMs:0,gain:1}))}});
    for(const row of clues)project=saveEditorialReveal(project,id,{id:row.id,name:row.name,audienceTargetMs:row.time,
      happens:{kind:'frame',shotId:IDS.shot,occurrenceId,sourceTimeMs:0},knowledge:[],reactions:[],
      evidence:[{id:crypto.randomUUID(),at:{kind:'mix-audio',clipId:row.clipId},channel:'sound',note:'独立音效',disposition:'review'}]});
    return {id,clues};
  };
  const old=make('旧戏',[100,400]), target=make('新戏',[700,300]);
  editorProjectStore.open('reveal-order.pandastage',project);
  const snapshot=editorProjectStore.getSnapshot()!;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const preview=vi.fn(()=>true),actions={preview} as unknown as GenesisScriptActions;
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  try {
    await act(()=>root.render(createElement(GenesisScriptContext.Provider,{value:actions},
      createElement(EditorialRevealPanel,{snapshot,sequenceId:target.id}))));
    const choose=(label:string,value:string)=>act(()=>{const field=[...host.querySelectorAll('label')].find(row=>row.textContent?.startsWith(label))!.querySelector('select')!;
      field.value=value;field.dispatchEvent(new Event('change',{bubbles:true}));});
    const click=(label:string)=>act(()=>{const button=[...host.querySelectorAll('button')].find(row=>row.textContent===label)!;expect(button.disabled).toBe(false);button.click();});
    choose('当前工程来源序列',old.id);choose('来源线索 1',old.clues[0]!.id);choose('新戏线索 1',target.clues[0]!.id);
    choose('来源线索 2',old.clues[1]!.id);choose('新戏线索 2',target.clues[1]!.id);
    await click('核对换序');expect(host.textContent).toContain('700 → 300ms');
    await click('试听换序');expect(preview).toHaveBeenCalledOnce();expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await click('取消换序');expect(editorProjectStore.getSnapshot()).toBe(snapshot);
    await click('核对换序');await click('采用换序');
    expect(editorProjectStore.getSnapshot()!.project.editorialSequences!.find(row=>row.id===target.id)?.audioMix?.clips?.map(row=>row.startMs)).toEqual([300,700]);
    expect(editorProjectStore.undo()).toBe(true);expect(editorProjectStore.getSnapshot()!.project).toEqual(snapshot.project);
  }finally{await act(()=>root.unmount());host.remove();vi.unstubAllGlobals();editorProjectStore.clear();}
});

it('switches to an exact actor and occurrence as-of rehearsal context without showing future author notes', async () => {
  const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID(), otherOccurrence = crypto.randomUUID(),
    clueId = crypto.randomUUID(), cueId = crypto.randomUUID(), otherRole = crypto.randomUUID(), otherVoice = crypto.randomUUID();
  const point = (sourceTimeMs: number) => ({ kind: 'frame' as const, occurrenceId, shotId: IDS.shot, sourceTimeMs });
  const source = buildProject();
  const withOther = { ...source, characters: [...source.characters,
    { ...source.characters[0]!, id: otherRole, name: '导演正在标记的人物', defaultVoiceProfileId: otherVoice }],
    voiceProfiles: [...source.voiceProfiles, { ...source.voiceProfiles[0]!, id: otherVoice, characterId: otherRole }],
  };
  const project = saveEditorialReveal(saveEditorialSequence(withOther, { id: sequenceId, name: '正片', occurrences: [
    { id: occurrenceId, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 },
    { id: otherOccurrence, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 },
  ], subtitleCues: [{ id: cueId, text: '另段待编辑字幕', startMs: 1100, endMs: 1200 }] }), sequenceId, { id: clueId, name: '未来秘密名称', happens: point(100), audienceTargetMs: 700,
    knowledge: [{ kind: 'character', characterId: IDS.character, state: 'unaware', at: point(200), note: '独白私密说明' },
      { kind: 'character', characterId: IDS.character, state: 'saw', at: point(650), note: '未来秘密内容' }], evidence: [], reactions: [] });
  editorProjectStore.open('knowledge.pandastage', project);
  const snapshot = editorProjectStore.getSnapshot()!;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div')), root = createRoot(host);
  const preview = vi.fn(() => true), actions = { preview } as unknown as GenesisScriptActions;
  try {
    await act(() => root.render(createElement(GenesisScriptContext.Provider, { value: actions },
      createElement(EditorialRevealPanel, { snapshot, sequenceId }))));
    const clueSelect = [...host.querySelectorAll('select')].find(row => [...row.options].some(option => option.value === clueId))!;
    const change = (field: HTMLInputElement | HTMLSelectElement, value: string) => act(() => {
      if (field instanceof HTMLInputElement) Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
      else field.value = value;
      field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
    });
    const click = (label: string) => act(() => [...host.querySelectorAll('button')].find(row => row.textContent === label)!.click());
    await change(clueSelect, clueId);
    const authorOccurrence = () => [...host.querySelectorAll('select')].find(row => [...row.options].some(option => option.value === otherOccurrence))!;
    const authorSource = () => [...host.querySelectorAll('select')].find(row => [...row.options].some(option => option.value === 'sequence-subtitle:' + cueId))!;
    const authorActor = () => [...host.querySelectorAll('select')].find(row => [...row.options].some(option => option.value === IDS.character))!;
    await change(authorOccurrence(), otherOccurrence);
    await change(authorSource(), 'sequence-subtitle:' + cueId);
    await change(authorActor(), otherRole);
    expect(authorActor().value).toBe(otherRole);
    expect(host.textContent).toContain('未来秘密内容');
    await click('进入试演时点知情');
    await change(host.querySelector<HTMLSelectElement>('select[aria-label="试演人物"]')!, IDS.character);
    await change(host.querySelector<HTMLSelectElement>('select[aria-label="试演镜头引用"]')!, occurrenceId);
    const time = host.querySelector<HTMLInputElement>('input[aria-label="试演时点"]')!;
    await change(time, '300');
    await click('核对该时点知情');
    expect(host.textContent).toContain('已登记：不知情（此处）');
    expect(host.textContent).not.toMatch(/未来秘密名称|未来秘密内容|独白私密说明/u);
    await click('导演停在已登记依据');
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ activeEditorialSequenceId: sequenceId }), IDS.shot,
      'project', expect.objectContaining({ startTimeMs: 200, startPaused: true }));
    await change(time, '800');
    expect(host.textContent).not.toContain('已登记：不知情（此处）');
    await click('核对该时点知情');
    expect(host.textContent).toContain('已登记：看见');
    expect(host.textContent).not.toContain('未来秘密内容');
    await click('返回导演完整线索');
    expect(authorActor().value).toBe(otherRole);
    expect(authorOccurrence().value).toBe(otherOccurrence);
    expect(authorSource().value).toBe('sequence-subtitle:' + cueId);
    expect(editorProjectStore.getSnapshot()).toBe(snapshot);
  } finally { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); editorProjectStore.clear(); }
});
