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
