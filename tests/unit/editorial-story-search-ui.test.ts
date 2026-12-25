// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueService, ProjectSchema } from '../../src/domain';
import { EditorialStorySearch } from '../../src/renderer/shell/EditorialStorySearch';
import { buildProject, IDS } from './domain/testProject';

it('opens the GUI search result for the second appearance with its own output clock', async () => {
  const base = new DialogueService().create(buildProject(), {
    shotId: IDS.shot, text: '又见面了', pointTimeMs: 250, speakerType: 'narrator',
  });
  const sequenceId = crypto.randomUUID(), occurrences = [crypto.randomUUID(), crypto.randomUUID()].map(id =>
    ({ id, shotId: IDS.shot, sourceInMs: 0, sourceOutMs: 1000 }));
  const project = ProjectSchema.parse({ ...base, activeEditorialSequenceId: sequenceId, editorialSequences: [{ id: sequenceId, name: '重复', occurrences }] });
  const host = document.createElement('div'), root = createRoot(host);
  const preview = vi.fn(() => true), openHistory = vi.fn(() => true);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    await act(async () => root.render(createElement(EditorialStorySearch, { project, revision: 9, blocked: false, preview, openHistory })));
    await act(async () => host.querySelector('button')!.click());
    const input = host.querySelector('input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '又见面了');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const buttons = [...host.querySelectorAll('button')].filter(button => button.textContent === '看片定位');
    expect(buttons).toHaveLength(2);
    await act(async () => buttons[1]!.click());
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ occurrenceId: occurrences[1]!.id, outputTimeMs: expect.any(Number) }), 9);
    await act(async () => [...host.querySelectorAll('button')].filter(button => button.textContent === '查此出镜历史')[1]!.click());
    expect(openHistory).toHaveBeenCalledWith(expect.objectContaining({ occurrenceId: occurrences[1]!.id, shotId: IDS.shot }), 9);
  } finally { await act(async () => root.unmount()); vi.unstubAllGlobals(); }
});
