// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { handoffFixture } from '../helpers/propHandoffFixture';
import { PropGroupControl } from '../../src/renderer/features/properties/PropGroupControl';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { propGroupMembers } from '../../src/domain/services/PropGroupService';

it('uses actual persistent group selection and one native history entry per control operation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const { project, shotId, input } = handoffFixture();
  const initialShot = project.shots.find(row => row.id === shotId)!;
  const source = initialShot.layers.find(row => row.id === input.propId)!.source;
  if (source.kind !== 'asset') throw Error('fixture');
  editor.open('/prop-group.pandastage', project);
  shotStore.select(shotId);
  selectionStore.clear();
  timelineUiStore.seek(0, initialShot.durationMs);
  const draw = async () => {
    const snapshot = editor.getEditingSnapshot()!;
    const shot = snapshot.project.shots.find(row => row.id === shotId)!;
    const layer = shot.layers.find(row => row.id === selectionStore.getSelectedLayerId()) ?? null;
    await act(async () => root.render(createElement(PropGroupControl, { snapshot, shot, layer, timeMs: timelineUiStore.getSnapshot().currentTimeMs, suspended: false })));
    container.querySelector('details')!.open = true;
  };
  const choose = async (value: string) => {
    const select = container.querySelector('select')!;
    await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
  };
  const click = async (label: string) => {
    const button = [...container.querySelectorAll('button')].find(row => row.textContent === label)!;
    expect(button).toBeDefined();
    await act(async () => button.click());
  };
  try {
    await draw();
    await choose(source.assetId);
    await click('铺设道具组');
    const groupId = selectionStore.getSelectedLayerId()!;
    const members = propGroupMembers(editor.getEditingSnapshot()!.project.shots.find(row => row.id === shotId)!, groupId);
    expect(members).toHaveLength(99);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await draw();
    const member = members[1]!;
    const options = [...container.querySelectorAll<HTMLSelectElement>('select')[0]!.options].slice(1);
    expect(options).toHaveLength(99);
    expect(options.map(option => option.textContent)).toEqual(members.map(row => row.name + ' · 组内'));
    expect(options.map(option => option.value)).toEqual(members.map(row => row.id));
    await choose(member.id);
    await draw();
    await click('从当前帧独立');
    expect(editor.history.getSnapshot().undoCount).toBe(2);
    timelineUiStore.seek(500, initialShot.durationMs);
    await draw();
    await click('从当前帧归组');
    expect(editor.history.getSnapshot().undoCount).toBe(3);
    const result = editor.getEditingSnapshot()!.project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === member.id)!;
    expect(result.parentKeys?.map(row => row.parentLayerId)).toEqual([null,groupId]);
    // Renaming two entries must keep their internal selection identities while
    // displaying a creator-readable position in the existing group layer order.
    const first = members[0]!;
    editor.updateProject({
      ...editor.getEditingSnapshot()!.project,
      shots: editor.getEditingSnapshot()!.project.shots.map(row => row.id === shotId ? {
        ...row, layers: row.layers.map(candidate => candidate.id === first.id || candidate.id === member.id
          ? { ...candidate, name: '同名道具' } : candidate),
      } : row),
    }, '测试同名');
    await draw();
    const duplicateOptions = [...container.querySelectorAll('option')].filter(row => row.value === first.id || row.value === member.id);
    expect(duplicateOptions.map(row => row.textContent)).toEqual(['同名道具 · 层序 1 · 组内', '同名道具 · 层序 2 · 组内']);
    expect(duplicateOptions.map(row => row.value)).toEqual([first.id, member.id]);
    await choose(first.id);
    expect(selectionStore.getSelectedLayerId()).toBe(first.id);
  } finally {
    await act(async () => root.unmount());
    editor.clear(); container.remove(); vi.unstubAllGlobals();
  }
});

it('allows the director to choose a role-bound image as independent ordinary props', async () => {
  const { buildProject, IDS } = await import('./domain/testProject');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const project = buildProject(), shot = project.shots[0]!;
  editor.open('/prop-role-reuse.pandastage', project);
  shotStore.select(shot.id);
  selectionStore.clear();
  timelineUiStore.seek(0, shot.durationMs);
  try {
    await act(async () => root.render(createElement(PropGroupControl, { snapshot: editor.getEditingSnapshot()!, shot, layer: null, timeMs: 0, suspended: false })));
    const select = container.querySelector('select')!;
    expect([...select.options].find(option => option.value === IDS.assetChar)?.textContent).toContain('角色表情原图');
    await act(async () => { select.value = IDS.assetChar; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const count = [...container.querySelectorAll('input')].find(el => el.parentElement?.textContent?.includes('数量'))!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(count, '2');
      count.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => [...container.querySelectorAll('button')].find(row => row.textContent === '铺设道具组')!.click());
    const after = editor.getEditingSnapshot()!.project;
    const members = propGroupMembers(after.shots[0]!, selectionStore.getSelectedLayerId()!);
    expect(members.length).toBeGreaterThan(0);
    expect(members.every(member => member.source.kind === 'asset' && member.source.assetId === IDS.assetChar)).toBe(true);
    expect(after.characters).toEqual(project.characters);
    expect(after.assets).toEqual(project.assets);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  } finally {
    await act(async () => root.unmount());
    editor.clear(); container.remove(); vi.unstubAllGlobals();
  }
});
