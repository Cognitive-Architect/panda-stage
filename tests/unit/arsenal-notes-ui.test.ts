// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { editArsenalNote } from '../../src/domain/services/ArsenalNotes';
import { ArsenalNotesDialog } from '../../src/renderer/features/assets/ArsenalNotesDialog';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { buildProject, IDS } from './domain/testProject';

afterEach(() => { editorProjectStore.clear(); vi.unstubAllGlobals(); });

async function mount() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onBack = vi.fn(), onJump = vi.fn();
  await act(async () => root.render(createElement(ArsenalNotesDialog, { onBack, onJump })));
  const click = (label: string) => act(async () => document.querySelector<HTMLButtonElement>('[aria-label="' + label + '"]')!.click());
  const dispose = async () => { await act(async () => root.unmount()); host.remove(); };
  return { click, onBack, onJump, dispose };
}

it('opens the saved shot, exact frame and layer without changing any project content', async () => {
  const p = editArsenalNote(buildProject(), IDS.shot, {
    kind: 'add', timeMs: 500, layerId: IDS.layerChar, category: 'repair', text: '衣摆跟着膝盖轻颤',
  }, 'agent').project;
  editorProjectStore.open('D:/inn', p);
  shotStore.duplicate(IDS.shot);
  const before = editorProjectStore.getSnapshot();
  const { click, onJump, dispose } = await mount();
  try {
    const shortcut = document.querySelector<HTMLButtonElement>('.arsenal-notes-empty button')!;
    expect(shortcut.textContent).toContain('1 条场记');
    await act(async () => shortcut.click());
    expect(shotStore.getCurrentShotId()).not.toBe(IDS.shot);
    expect(document.querySelector('dialog')!.textContent).toContain('衣摆跟着膝盖轻颤');
    await click('跳到 F12');
    expect(shotStore.getCurrentShotId()).toBe(IDS.shot);
    expect(timelineUiStore.getSnapshot().currentTimeMs).toBe(500);
    expect(selectionStore.getSelectedLayerId()).toBe(IDS.layerChar);
    expect(onJump).toHaveBeenCalledOnce();
    expect(editorProjectStore.getSnapshot()).toBe(before);
  } finally { await dispose(); }
});

it.each([
  { category: 'repair', text: '修复衣摆抖动' },
  { category: 'protect', text: '保留停顿' },
] as const)('shows a changed note before allowing deletion of the new $category version', async update => {
  const { project, value: id } = editArsenalNote(buildProject(), IDS.shot, {
    kind: 'add', timeMs: 500, category: 'repair', text: '保留停顿',
  }, 'director');
  editorProjectStore.open('D:/inn', project);
  const { click, dispose } = await mount();
  try {
    await click('编辑场记');
    await act(async () => {
      editorProjectStore.editProject(p => editArsenalNote(p, IDS.shot, { kind: 'revise', id, ...update }, 'agent').project);
    });
    const revised = editorProjectStore.getSnapshot();
    await click('保存场记');
    await click('删除场记');
    expect(editorProjectStore.getSnapshot()).toBe(revised);
    expect(document.querySelector<HTMLTextAreaElement>('[aria-label=场记内容]')!.value).toBe(update.text);
    expect(document.querySelector<HTMLSelectElement>('[aria-label=场记类型]')!.value).toBe(update.category);
    expect(document.querySelector('[role=alert]')!.textContent).toContain('已变');
    await click('删除场记');
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes).toBeUndefined();
  } finally { await dispose(); }
});

it('captures the current frame on add, keeps the draft local and does not write it into a reopened instance', async () => {
  const p = buildProject();
  editorProjectStore.open('D:/inn', p);
  selectionStore.select(IDS.layerChar);
  timelineUiStore.seek(750, 3000);
  const { click, onBack, dispose } = await mount();
  try {
    const content = () => document.querySelector<HTMLTextAreaElement>('[aria-label=场记内容]')!;
    const fill = async () => {
      await click('添加场记');
      await act(async () => {
        const el = content();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, '保护停顿');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await fill();
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes).toBeUndefined();
    await act(async () => { content().dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(onBack).not.toHaveBeenCalled();
    expect(content()).toBeNull();
    await fill();
    await click('保存场记');
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes).toMatchObject([
      { source: 'director', layerId: IDS.layerChar, timeMs: 750, text: '保护停顿' },
    ]);
    await click('编辑场记');
    await act(async () => { editorProjectStore.open('D:/inn', p); });
    expect(document.querySelector('[aria-label=保存场记]')).toBeNull();
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes).toBeUndefined();
  } finally { await dispose(); }
});

it('records a director-declared repair attempt against automatic before/after input fingerprints without overwriting the problem', async () => {
  const { project } = editArsenalNote(buildProject(), IDS.shot, { kind: 'add', timeMs: 500, category: 'repair', text: '滑步出现' }, 'director');
  editorProjectStore.open('D:/notes', project);
  await act(async () => { editorProjectStore.editProject(p => ({ ...p, characters: p.characters.map(character => ({ ...character, name: '修后' })) })); });
  const { click, dispose } = await mount();
  try {
    await click('记录修复尝试');
    await act(async () => {
      const input = document.querySelector<HTMLTextAreaElement>('[aria-label=修法说明]')!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '保留支撑再调整');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const result = document.querySelector<HTMLSelectElement>('[aria-label=修复结果]')!;
      result.value = 'director-confirmed'; result.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('保存修复尝试');
    const notes = editorProjectStore.getSnapshot()!.project.arsenalNotes!;
    expect(notes[0]).toMatchObject({ text: '滑步出现', repairHistory: [{ problem: '滑步出现', solution: '保留支撑再调整', outcome: 'director-confirmed', source: 'director' }] });
    expect(document.querySelector('dialog')!.textContent).toContain('记录为人工结果，不代表实际画面已复测');
    editorProjectStore.undo();
    expect(editorProjectStore.getSnapshot()!.project.arsenalNotes![0]!.repairHistory).toBeUndefined();
  } finally { await dispose(); }
});
