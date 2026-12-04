// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService } from '../../src/domain';
import { RightInspector, type RightInspectorProps } from '../../src/renderer/shell/RightInspector';
import { dialogueSelectionStore } from '../../src/renderer/stores/dialogueSelectionStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

it('keeps the docked subtitle target and discards blur from a displaced clip', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { assets: { readThumbnail: vi.fn(async () => ({ ok: true, status: 'missing' })) } });
  const service = new DialogueService();
  const source = buildProject();
  const input = { shotId: IDS.shot, characterId: source.characters[0]!.id };
  const first = service.create(source, { ...input, text: 'First', pointTimeMs: 0 });
  const project = service.create(first, { ...input, text: 'Second', pointTimeMs: 750 });
  const [a, b] = project.shots[0]!.dialogues;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    editorProjectStore.open('D:/test-docked-dialogue', project);
    shotStore.select(IDS.shot);
    dialogueSelectionStore.select(a!.id);
    await act(async () => root.render(createElement<RightInspectorProps>(RightInspector, { embedded: true, shellMode: 'landscape' })));
    const copy = container.querySelector<HTMLTextAreaElement>('[data-testid="dialogue-inspector-text"]')!;
    const speaker = container.querySelector<HTMLDetailsElement>('[data-testid="dialogue-inspector-speaker-section"]')!;
    const audio = container.querySelector<HTMLDetailsElement>('[data-testid="dialogue-inspector-audio-section"]')!;
    expect(speaker.tagName).toBe('DETAILS');
    expect(audio.tagName).toBe('DETAILS');
    expect(speaker.open || audio.open).toBe(false);
    const changeText = (value: string) => {
      copy.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(copy, value);
      copy.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => changeText('Updated first'));
    await act(async () => copy.blur());
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues[0]!.text).toBe('Updated first');
    await act(async () => changeText('New caption'));
    expect(copy.value).toBe('New caption');
    await act(async () => {
      dialogueSelectionStore.select(b!.id);
      copy.blur();
    });
    expect(container.querySelector('[data-testid="dialogue-inspector"]')?.getAttribute('data-dialogue-id')).toBe(b!.id);
    expect(editorProjectStore.getSnapshot()!.revision).toBe(1);
    expect(editorProjectStore.getSnapshot()!.project.shots[0]!.dialogues.map(item => item.text)).toEqual(['Updated first', 'Second']);
  } finally {
    await act(async () => root.unmount());
    dialogueSelectionStore.clear();
    editorProjectStore.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
