// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterVoiceProfileEditor } from '../../src/renderer/features/characters/CharacterVoiceProfileEditor';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

it('creates a second real profile and chooses default and thought independently in character settings', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const select = (label: string) => [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
  const choose = async (label: string, value: string) => act(async () => {
    const input = select(label);
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const type = async (label: string, value: string) => act(async () => {
    const input = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  try {
    editorProjectStore.open('/voice-profile-ui.pandastage', buildProject());
    await act(async () => root.render(createElement(CharacterVoiceProfileEditor, { characterId: IDS.character })));
    await act(async () => { host.querySelector('details')!.open = true; });
    const unchanged = editorProjectStore.getSnapshot()!;
    expect(unchanged.project.voiceProfiles[0]).not.toHaveProperty('volume');
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(editorProjectStore.getSnapshot()).toBe(unchanged);
    expect(editorProjectStore.getSnapshot()!.project.voiceProfiles[0]).not.toHaveProperty('settingsEdited');
    await choose('编辑配置', 'new');
    await type('配置名称', '心声');
    await type('合成语速', '0.8');
    await type('合成音高', '-0.3');
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    const added = editorProjectStore.getSnapshot()!.project.voiceProfiles.at(-1)!;
    expect(added).toMatchObject({ name: '心声', rate: 0.8, pitch: -0.3 });
    await choose('默认心声', added.id);
    expect(editorProjectStore.getSnapshot()!.project.voiceProfiles.at(-1)?.thoughtDefault).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.characters[0]?.defaultVoiceProfileId).toBe(IDS.voiceProfile);
    await act(async () => { expect(editorProjectStore.undo()).toBe(true); });
    expect(editorProjectStore.getSnapshot()!.project.voiceProfiles.at(-1)?.thoughtDefault).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
    editorProjectStore.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});
