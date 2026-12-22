// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { ProjectSchema, planScriptPerformance } from '../../src/domain';
import { captureGenesisScriptSource } from '../../src/domain/scene/genesisScriptUpdate';
import { ScriptLineRevisionControl } from '../../src/renderer/features/shots/ScriptLineRevisionControl';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { dialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject } from './domain/testProject';

it('chooses the correct repeated original sentence, previews/cancels without history, jumps back, and only adopts text', async () => {
  const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = true;
  const script = '镜头：开场\n背景：背景\n出场：熊猫\n时长：4s\n对白：\n熊猫：一样。\n熊猫：一样。';
  const model = ProjectSchema.parse(captureGenesisScriptSource(planScriptPerformance({ ...buildProject(), shots: [] }, script, { bindSpeakerInstances: true })));
  const source = model.genesisScriptSources![0]!;
  const shot = model.shots[0]!;
  const picked = shot.dialogues[1]!;
  editor.open('C:/synthetic-line-revision.pandastage', model);
  const opened = editor.getSnapshot()!;
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  function TestSurface() {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot, editor.getSnapshot)!;
    return createElement(ScriptLineRevisionControl, { snapshot, sourceId: source.id, disabled: false });
  }
  const button = (name: string) => [...host.querySelectorAll('button')].find(row => row.textContent === name)! as HTMLButtonElement;
  const click = async (name: string) => act(() => button(name).click());
  try {
    await act(() => root.render(createElement(TestSurface)));
    const select = host.querySelector<HTMLSelectElement>('select')!;
    await act(() => { select.value = `${shot.id}:${picked.id}`; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const input = host.querySelector<HTMLTextAreaElement>('textarea')!;
    const edit = async () => act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '只改第二句。');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await edit(); await click('查看改稿影响');
    expect(host.textContent).toContain('新稿：只改第二句。');
    expect(editor.getSnapshot()).toBe(opened);
    await click('定位对白');
    expect(shotStore.getCurrentShotId()).toBe(shot.id);
    expect(dialogueSelectionStore.getSelectedDialogueId()).toBe(picked.id);
    await click('取消');
    expect(editor.getSnapshot()).toBe(opened);
    expect(button('只采纳文字').disabled).toBe(true);
    await edit(); await click('查看改稿影响'); await click('只采纳文字');
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues.map(line => line.text)).toEqual(['一样。', '只改第二句。']);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editor.undo()).toBe(true);
    expect(editor.getSnapshot()!.project.shots[0]!.dialogues).toEqual(shot.dialogues);
  } finally {
    await act(() => root.unmount()); host.remove(); editor.clear(); env.IS_REACT_ACT_ENVIRONMENT = false;
  }
});
