// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { CharacterService, DialogueService, ProjectSchema } from '../../src/domain';
import { RightInspector } from '../../src/renderer/shell/RightInspector';
import { dialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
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
    await choose('来源', 'edge');
    expect(host.textContent).toContain('当前仅保存配置；音色尚未联网核验，不发送台词。');
    expect(editorProjectStore.getSnapshot()).toBe(unchanged);
    await choose('来源', '');
    await act(async () => { host.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
    expect(editorProjectStore.getSnapshot()).toBe(unchanged);
    expect(editorProjectStore.getSnapshot()!.project.voiceProfiles[0]).not.toHaveProperty('settingsEdited');
    expect(select('新对白默认演法').value).toBe('auto');
    await choose('新对白默认演法', 'angry');
    expect(editorProjectStore.getSnapshot()!.project.characters[0]?.defaultSpeechPerformance).toBe('angry');
    await choose('新对白默认演法', 'calm');
    expect(editorProjectStore.getSnapshot()!.project.characters[0]?.defaultSpeechPerformance).toBe('calm');
    await choose('新对白默认演法', 'auto');
    expect(select('新对白默认演法').value).toBe('auto');
    expect(editorProjectStore.getSnapshot()!.project.characters[0]).not.toHaveProperty('defaultSpeechPerformance');
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(unchanged.project.shots);
    const newLine = new DialogueService().createManyTimed(editorProjectStore.getSnapshot()!.project, {
      shotId: IDS.shot, lines: [{ characterId: IDS.character, text: '自动新句', startMs: 0, endMs: 500 }],
    }).project.shots[0]!.dialogues[0]!;
    expect(newLine).not.toHaveProperty('speechPerformance');
    await act(async () => { expect(editorProjectStore.undo()).toBe(true); });
    expect(select('新对白默认演法').value).toBe('calm');
    await act(async () => { expect(editorProjectStore.redo()).toBe(true); });
    expect(select('新对白默认演法').value).toBe('auto');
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


it('changes a line voice in the docked inspector without replacing its visual Character identity', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) } });
  const actors = new CharacterService();
  let project = actors.createVoiceProfile(buildProject(), IDS.character, {
    name: '心声', locale: 'zh-CN', rate: 0.8, pitch: -0.3,
  });
  const thoughtId = project.voiceProfiles.at(-1)!.id;
  project = actors.setThoughtVoiceProfile(project, IDS.character, thoughtId);
  project = new DialogueService().createManyTimed(project, { shotId: IDS.shot, lines: [
    { characterId: IDS.character, speakerLayerId: IDS.layerChar, text: '测试', startMs: 0, endMs: 500, durationMode: 'manual' },
  ] }).project;
  const initial = project.shots[0]!.dialogues[0]!;
  // A role's prospective default must neither rewrite old lines nor prevent
  // an explicit return of one line to unassigned automatic arrangement.
  project = actors.setDefaultSpeechPerformance(project, IDS.character, 'angry');
  expect(project.shots[0]!.dialogues[0]).toEqual(initial);
  // Preserve an authored cue, not just an empty timeline, across the reset.
  project = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id === IDS.shot ? {
    ...shot, timelineEvents: [...shot.timelineEvents, { id: crypto.randomUUID(), layerId: IDS.layerChar,
      type: 'mouth-cue', state: 'rest', startMs: 200, endMs: 200 }],
  } : shot) });
  expect(initial.speakerLayerId).toBe(IDS.layerChar);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    editorProjectStore.open('/voice-profile-line-ui.pandastage', project);
    shotStore.select(IDS.shot);
    dialogueSelectionStore.select(initial.id);
    await act(async () => root.render(createElement(RightInspector, {})));
    const section = host.querySelector<HTMLDetailsElement>('[data-testid="dialogue-inspector-speaker-section"]')!;
    await act(async () => { section.open = true; });
    const line = () => editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues[0]!;
    const voice = section.querySelector<HTMLSelectElement>('select[aria-label="单句声音配置"]')!;
    const context = section.querySelector<HTMLSelectElement>('select[aria-label="声音情境"]')!;
    const choose = async (select: HTMLSelectElement, value: string) => act(async () => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect([...voice.options].map(option => option.value)).toEqual(['inherit', IDS.voiceProfile, thoughtId]);
    expect(voice.value).toBe('inherit');
    const performance = host.querySelector<HTMLSelectElement>('select[aria-label="说话演法"]')!;
    expect(performance.value).toBe('auto');
    await choose(performance, 'offscreen');
    expect(line()).toMatchObject({ speechPerformance: 'offscreen', voiceProfileId: IDS.voiceProfile });
    await choose(performance, 'excited');
    expect(line().speechPerformance).toBe('excited');
    await choose(performance, 'calm');
    expect(line().speechPerformance).toBe('calm');
    const service = new DialogueService();
    expect(() => service.setSpeechArrangement(editorProjectStore.getSnapshot()!.project, IDS.shot, initial.id, 'classic')).toThrow('显式演法');
    await choose(performance, 'auto');
    expect(performance.value).toBe('auto');
    expect(line()).toEqual(initial);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
    for (const arrangement of ['classic', 'natural', 'refined'] as const) {
      const candidate = service.setSpeechArrangement(editorProjectStore.getSnapshot()!.project, IDS.shot, initial.id, arrangement);
      expect(candidate.shots[0]!.dialogues[0]).toEqual({ ...initial, speechArrangement: arrangement });
      expect(candidate.shots[0]!.timelineEvents).toEqual(project.shots[0]!.timelineEvents);
    }
    await act(async () => { expect(editorProjectStore.undo()).toBe(true); });
    expect(performance.value).toBe('calm');
    await act(async () => { expect(editorProjectStore.redo()).toBe(true); });
    expect(performance.value).toBe('auto');
    await choose(context, 'thought');
    expect(line()).toMatchObject({ characterId: IDS.character, voiceProfileId: thoughtId, voiceContext: 'thought' });
    await choose(voice, IDS.voiceProfile);
    expect(line()).toMatchObject({ characterId: IDS.character, voiceProfileId: IDS.voiceProfile, voiceContext: 'thought' });
    await choose(voice, 'inherit');
    expect(line()).toMatchObject({ characterId: IDS.character, voiceProfileId: thoughtId, voiceContext: 'thought' });
    expect(line().speakerLayerId).toBe(IDS.layerChar);
    expect(editorProjectStore.getSnapshot()!.project.characters).toEqual(project.characters);
    expect(section.querySelectorAll('[role="radiogroup"]')).toHaveLength(1);
  } finally {
    await act(async () => root.unmount());
    dialogueSelectionStore.clear();
    editorProjectStore.clear();
    host.remove();
    vi.unstubAllGlobals();
  }
});
