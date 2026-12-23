// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorialTransitionChoicePanel } from '../../src/renderer/features/shots/EditorialTransitionChoicePanel';
import { GenesisScriptContext } from '../../src/renderer/features/shots/GenesisScriptContext';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { saveEditorialSequence } from '../../src/domain/services/EditorialSequenceService';
import { ProjectSchema } from '../../src/domain';
import { buildProject, IDS } from './domain/testProject';

it('previews the exact selected sound and cut, then adopts, independently reverses, restores and undoes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host), base = buildProject(), sequenceId = crypto.randomUUID(), clipId = crypto.randomUUID(), assetId = crypto.randomUUID();
  const rows = Array.from({ length: 3 }, () => ({ id: crypto.randomUUID(), shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 }));
  const source = saveEditorialSequence(ProjectSchema.parse({ ...base, assets: [...base.assets,
    { id: assetId, kind: 'audio', name: '击掌', relativePath: 'assets/sound.wav', mimeType: 'audio/wav', durationMs: 1000 }] }), {
    id: sequenceId, name: '正片', occurrences: rows, audioMix: { clips: [{ id: clipId, assetId, name: '击掌', bus: 'effects',
      startMs: 790, endMs: 1060, gain: 1, offsetMs: 0 }] },
  });
  const preview = vi.fn(() => true);
  const actions = { preview, plan: vi.fn(), commit: vi.fn() };
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    return createElement(GenesisScriptContext.Provider, { value: actions },
      createElement(EditorialTransitionChoicePanel, { snapshot, sequence: snapshot.project.editorialSequences![0]!, disabled: false }));
  };
  const label = (name: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(name))!;
  const click = async (name: string) => { await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === name)!.click()); };
  const select = async (name: string, value: string) => {
    const node = label(name).querySelector('select')!;
    await act(async () => { node.value = value; node.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  const input = async (name: string, value: string) => {
    const node = label(name).querySelector('input')!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, value);
      node.dispatchEvent(new Event('input', { bubbles: true })); });
  };
  try {
    editor.open('transition-choice.pandastage', source);
    await act(async () => root.render(createElement(Harness)));
    const before = editor.getSnapshot();
    await select('相邻剪辑点', rows[1]!.id);
    await select('绑定混音轨', clipId);
    await input('选择理由', '击掌跨镜');
    await input('跨镜音轨音量', '0.5');
    await click('试剪声画选择');
    expect(preview).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('试剪剪辑点 840–1000ms');
    expect(host.textContent).toContain('所选音轨 击掌 · 790–1060ms');
    expect(editor.getSnapshot()).toBe(before);
    await click('采用声画选择');
    const adopted = editor.getSnapshot()!.project.editorialSequences![0]!;
    expect(adopted.transitionChoices?.[0]).toMatchObject({ applied: true, choice: { after: { clip: { id: clipId, gain: .5 } } } });
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await click('撤回此声画选择');
    expect(editor.getSnapshot()!.project.editorialSequences![0]!.audioMix?.clips?.[0]?.gain).toBe(1);
    await click('恢复此声画选择');
    expect(editor.getSnapshot()!.project.editorialSequences![0]).toEqual(adopted);
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project.editorialSequences![0]!.transitionChoices?.[0]?.applied).toBe(false);
    expect(editor.getSnapshot()!.project.shots).toEqual(source.shots);
    const beforeDiscard = editor.getSnapshot()!.project.editorialSequences![0]!;
    await click('移除声画留档');
    await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="confirm-dialog-confirm"]')!.click());
    expect(editor.getSnapshot()!.project.editorialSequences![0]!.transitionChoices).toEqual([]);
    expect(editor.getSnapshot()!.project.editorialSequences![0]!.occurrences).toEqual(beforeDiscard.occurrences);
    expect(editor.getSnapshot()!.project.editorialSequences![0]!.audioMix).toEqual(beforeDiscard.audioMix);
  } finally {
    await act(async () => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals();
  }
});
