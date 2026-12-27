// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterService, DialogueService, evaluateShotAtTime, projectShotDialogueVisual } from '../../src/domain';
import { CharacterSkinInspectorSection } from '../../src/renderer/features/properties/CharacterSkinInspectorSection';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

it('transfers a recorded line only for the confirmed cast, preserving playback, mouth and one-step undo', async () => {
  const source = buildProject();
  const audioId = crypto.randomUUID();
  source.assets.push({ kind: 'audio', id: audioId, name: '你好.wav', relativePath: 'assets/hello.wav',
    mimeType: 'audio/wav', durationMs: 2000 });
  const silentId = crypto.randomUUID();
  const shot = source.shots[0]!;
  shot.layers.push({ ...shot.layers.find(layer => layer.id === IDS.layerChar)!, id: silentId, zIndex: 8 });
  const choices = ['甲', '乙'].reduce((project, name) => new CharacterService().create(project, {
    name, expressions: [{ name: '正常', assetId: IDS.assetChar }], mouthOpenAssetId: IDS.assetChar2,
  }), source);
  const dialogue = new DialogueService();
  const voiced = dialogue.createManyTimedWithAudio(choices, { shotId: shot.id, lines: [
    { characterId: IDS.character, text: '你好', audioAssetId: audioId, startMs: 0, endMs: 1000, offsetMs: 300 },
  ] }).project;
  const project = dialogue.update(voiced, { shotId: shot.id, dialogueId: voiced.shots[0]!.dialogues[0]!.id,
    speakerLayerId: IDS.layerChar });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  editorProjectStore.open('D:/speaking-actor', project);
  const live = () => editorProjectStore.getSnapshot()!.project;
  const render = (layerId: string) => act(async () => root.render(createElement(CharacterSkinInspectorSection, {
    project: live(), shot: live().shots[0]!, layerId, currentTimeMs: 100,
  })));
  const apply = () => host.querySelector<HTMLButtonElement>('[data-testid="character-swap-apply"]')!;
  const consent = () => host.querySelector<HTMLInputElement>('[data-testid="character-swap-controls"] input[type=checkbox]');
  try {
    await render(IDS.layerChar);
    expect(consent()?.closest('label')?.textContent).toContain('1 句台词');
    expect(apply().disabled).toBe(true);
    await act(async () => consent()!.click());
    expect(apply().disabled).toBe(false);
    await render(silentId);
    expect(consent()).toBeNull();
    expect(apply().disabled).toBe(false);
    await render(IDS.layerChar);
    expect(consent()?.checked).toBe(false);
    await act(async () => consent()!.click());
    const target = choices.characters.at(-1)!;
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>('[data-testid="character-swap-select"]')!;
      select.value = target.id;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(consent()?.checked).toBe(false);
    expect(apply().disabled).toBe(true);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(0);
    await act(async () => consent()!.click());
    await act(async () => apply().click());
    const after = live().shots[0]!;
    expect(after.dialogues).toEqual([{ ...project.shots[0]!.dialogues[0], characterId: target.id,
      voiceProfileId: target.defaultVoiceProfileId }]);
    expect(after.audioClips).toEqual(project.shots[0]!.audioClips);
    const frame = projectShotDialogueVisual(live(), after, evaluateShotAtTime(after, 100, live()));
    expect(frame.layers.find(layer => layer.id === IDS.layerChar)?.mouthOverrideAssetId).toBe(IDS.assetChar2);
    expect(editorProjectStore.undo()).toBe(true);
    expect(live()).toEqual(project);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
