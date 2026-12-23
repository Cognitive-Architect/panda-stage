// @vitest-environment happy-dom
import { act, createElement, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { EditorialCueRetimeBatchPanel } from '../../src/renderer/features/shots/EditorialCueRetimeBatchPanel';
import { GenesisScriptContext } from '../../src/renderer/features/shots/GenesisScriptContext';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { editorialClock } from '../../src/domain/selectors/editorialClock';
import { editorialSecondaryRetimeFixture } from '../helpers/editorialSecondaryRetimeFixture';
import type { Project } from '../../src/domain';

it('requires explicit authorization of a measured secondary concession before offering the whole private candidate', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fixture = editorialSecondaryRetimeFixture();
  editor.open('secondary-retime-panel.pandastage', fixture.project);
  const before = editor.getSnapshot()!;
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const preview = vi.fn<(model: Project) => boolean>(() => true);
  const Harness = () => {
    const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot)!;
    return createElement(GenesisScriptContext.Provider, { value: { preview, plan: vi.fn(), commit: vi.fn() } },
      createElement(EditorialCueRetimeBatchPanel, { snapshot, sequence: snapshot.project.editorialSequences![0]!, disabled: false }));
  };
  const choose = (label: string, index: number, value: string) => act(async () => {
    const node = [...host.querySelectorAll('label')].filter(row => row.textContent?.startsWith(label))[index]!.querySelector('select')!;
    node.value = value; node.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const button = (title: string) => [...host.querySelectorAll('button')].find(node => node.textContent === title)!;
  const click = (title: string) => act(async () => { expect(button(title).disabled).toBe(false); button(title).click(); });
  try {
    await act(async () => root.render(createElement(Harness)));
    for (const [index, step] of fixture.input.steps.entries()) {
      await choose('指定出镜', index, step.occurrenceId);
      await choose('指定接点', index, step.cueId);
    }
    await click('先核对原停顿');
    expect(host.textContent).toContain('原停顿不足');
    expect(button('跨镜试播完整候选').disabled).toBe(true);
    expect(button('一次采纳完整候选').disabled).toBe(true);
    await click('跨镜试播原版');
    expect(preview.mock.calls[0]![0]).toBe(before.project);
    expect(host.textContent).toContain('保持原接点与关联声');
    await click('跨镜试播带声备选');
    const alternative = preview.mock.calls[1]![0];
    expect(editorialClock(alternative).spans[0]!.shot.timelineEvents.find(row => row.id === fixture.secondMove)).toMatchObject({ startMs: fixture.frame(10) });
    expect(editorialClock(alternative).spans[0]!.shot.audioClips.find(row => row.id === fixture.originalVoiceId))
      .toEqual(fixture.project.shots[0]!.audioClips.find(row => row.id === fixture.originalVoiceId));
    expect(editor.getSnapshot()).toBe(before);
    await click('一次采纳带声备选');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editorialClock(editor.getSnapshot()!.project).spans[0]!.shot.timelineEvents.find(row => row.id === fixture.secondMove)).toMatchObject({ startMs: fixture.frame(10) });
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(before.project);
    await click('先核对原停顿');
    await click('只授权此项次要位移让时并重新核对');
    expect(host.textContent).toContain('已获准次要动作让时 2 帧');
    expect(editor.getSnapshot()!.project).toEqual(before.project);
    await click('跨镜试播完整候选');
    const candidate = preview.mock.calls[2]![0];
    expect(editorialClock(candidate).spans[0]!.shot.timelineEvents.find(row => row.id === fixture.secondary)).toMatchObject({ startMs: fixture.frame(15), endMs: fixture.frame(18) });
    expect(candidate.shots).toEqual(fixture.project.shots);
    expect(editor.getSnapshot()!.project).toEqual(before.project);
    await click('一次采纳完整候选');
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    expect(editorialClock(editor.getSnapshot()!.project).spans[0]!.shot.timelineEvents.find(row => row.id === fixture.secondary)).toMatchObject({ startMs: fixture.frame(15), endMs: fixture.frame(18) });
    await act(async () => { expect(editor.undo()).toBe(true); });
    expect(editor.getSnapshot()!.project).toEqual(before.project);
  } finally { await act(async () => root.unmount()); editor.clear(); host.remove(); vi.unstubAllGlobals(); }
});
