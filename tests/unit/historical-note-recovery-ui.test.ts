// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { editArsenalNote } from '../../src/domain/services/ArsenalNotes';
import { HistoricalNoteRecovery } from '../../src/renderer/shell/HistoricalNoteRecovery';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { buildProject, IDS } from './domain/testProject';

afterEach(() => { editorProjectStore.clear(); vi.unstubAllGlobals(); });

it('previews exact missing notes and refuses changed current context before committing one Undo', async () => {
  const base = buildProject();
  const add = (project: typeof base, text: string) =>
    editArsenalNote(project, IDS.shot, { kind: 'add', category: 'repair', text, timeMs: 0 }, 'director').project;
  const historical = add(add(base, '旧修正'), '旧词');
  const current = add({ ...base, arsenalNotes: [{ ...historical.arsenalNotes![1]!, text: '新词' }] }, '今天场记');
  const path = '/test.pandastage';
  const request = { projectRoot: path, projectId: base.id, savedAtMs: 100, recoveryFilePath: path + '/recovery/exact', snapshotSha256: 'a'.repeat(64) };
  const historicalNotes = vi.fn(async () => ({ ok: true, notes: historical.arsenalNotes }));
  vi.stubGlobal('pandaStage', { recovery: { historicalNotes } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editorProjectStore.open(path, current);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const click = async (label: string) => act(async () => [...host.querySelectorAll('button')].find(button => button.textContent === label)!.click());
  try {
    await act(async () => root.render(createElement(HistoricalNoteRecovery, { target: request, disabled: false })));
    await click('预览局部场记恢复');
    const checks = host.querySelectorAll<HTMLInputElement>('input');
    expect(checks).toHaveLength(2);
    expect(checks[0]!.disabled).toBe(false);
    expect(checks[1]!.disabled).toBe(true);
    expect(host.textContent).toContain('当前：新词');
    expect(historicalNotes).toHaveBeenCalledWith(request);
    await act(async () => checks[0]!.click());
    editorProjectStore.editProject(project => add(project, '新出现的别条场记'));
    await click('恢复所选场记');
    expect(host.textContent).toContain('当前工程已变化');
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes).toHaveLength(3);
    await click('预览局部场记恢复');
    await act(async () => host.querySelector<HTMLInputElement>('input')!.click());
    await click('恢复所选场记');
    expect(historicalNotes).toHaveBeenCalledTimes(4);
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes).toHaveLength(4);
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes!.at(-1)).toEqual(historical.arsenalNotes![0]);
    expect(editorProjectStore.undo()).toBe(true);
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes).toHaveLength(3);
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes![0]!.text).toBe('新词');
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
