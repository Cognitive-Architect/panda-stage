// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { resolveLayerParentBindingAtTime } from '../../src/domain/layer-parent-space';
import { ProjectSchema } from '../../src/domain/models/project';
import { ShotService } from '../../src/domain/services/ShotService';
import { planPropHandoff } from '../../src/domain/services/PropHandoffService';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { PropHandoffControl } from '../../src/renderer/features/properties/PropHandoffControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore as editor } from '../../src/renderer/stores/EditorProjectStore';
import { selectionStore } from '../../src/renderer/stores/selectionStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { handoffFixture } from '../helpers/propHandoffFixture';
import { mouthFixture } from '../helpers/propMouthFixture';

it('does not silently switch actors and can deselect a companion that became locked', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const { project, shotId, input } = mouthFixture();
    const shot = project.shots[0]!, source = shot.layers.find(l => l.id === input.actorId)!;
    const extra = { ...source, id: crypto.randomUUID(), name: '另一个人物', zIndex: 6 };
    shot.layers.push(extra);
    const left = shot.layers.find(l => l.id === input.companionIds[0])!;
    left.visible = false;
    editor.open('/authored-choices.pandastage', project);
    shotStore.select(shotId);
    selectionStore.setSelectedLayerIds([input.propId], input.propId);
    timelineUiStore.seek(frameTimeMs(input.graspFrame), shot.durationMs);
    const render = async () => {
      const snapshot = editor.getEditingSnapshot()!, current = snapshot.project.shots[0]!;
      const layer = current.layers.find(l => l.id === input.propId)!;
      await act(() => root.render(createElement(PropHandoffControl, { snapshot, shot: current, layer, suspended: false })));
    };
    await render();
    const panel = container.querySelector('[data-testid="prop-mouth-action-panel"]')!;
    const select = panel.querySelector('select')!;
    await act(() => {
      select.value = input.actorId + ':authored';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const companion = () => panel.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(companion()).toBeTruthy();
    await act(() => companion()!.click());
    const lock = async (id: string) => {
      const before = editor.getEditingSnapshot()!.project;
      editor.updateProject({ ...before, shots: before.shots.map(s => ({ ...s,
        layers: s.layers.map(l => l.id === id ? { ...l, locked: true } : l) })) }, '锁定');
      await render();
    };
    await lock(left.id);
    expect(companion()?.checked).toBe(true);
    await act(() => companion()!.click());
    expect(panel.textContent).toContain('同步移动（0）');
    await lock(input.actorId);
    expect(select.value).toBe('');
    expect([...panel.querySelectorAll('button')].find(row => row.textContent === '检查嘴边开壳')?.disabled).toBe(true);
  } finally {
    await act(() => root.unmount()); container.remove(); editor.clear(); vi.unstubAllGlobals();
  }
});

it.each([false, true])('previews and adopts companion shells in one undo (palm hold %s)', async (carry) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const { project, shotId, input, palm } = mouthFixture();
    editor.open('/authored-mouth.pandastage', project);
    shotStore.select(shotId);
    selectionStore.setSelectedLayerIds([input.propId], input.propId);
    timelineUiStore.seek(frameTimeMs(input.graspFrame), project.shots[0]!.durationMs);
    const snapshot = editor.getEditingSnapshot()!, shot = snapshot.project.shots[0]!;
    const layer = shot.layers.find(row => row.id === input.propId)!;
    const onPreview = vi.fn();
    await act(() => root.render(createElement(PropHandoffControl, { snapshot, shot, layer, suspended: false, onPreview })));
    const panel = container.querySelector('[data-testid="prop-mouth-action-panel"]')!;
    expect(panel?.textContent).toContain('贴合嘴边');
    expect(panel.textContent).not.toContain('持物手骨');
    const button = (text: string) => [...panel.querySelectorAll('button')].find(row => row.textContent === text)!;
    const follow = [...panel.querySelectorAll('label')].find(row => row.textContent?.includes('左壳'))!.querySelector('input')!;
    await act(() => follow.click());
    if (carry) {
      const choice = panel.querySelector<HTMLSelectElement>('select[aria-label="跟随握点"]')!;
      expect(choice.value).toBe('');
      await act(() => { choice.value = palm.id; choice.dispatchEvent(new Event('change', { bubbles: true })); });
    }
    await act(() => button('检查嘴边开壳').click());
    expect(panel.querySelector('output')?.textContent).toContain('0.10 px');
    expect(panel.querySelector('output')?.textContent?.includes('离手 F8')).toBe(carry);
    if (carry) {
      const field = panel.querySelector<HTMLInputElement>('[aria-label="托住帧数"]')!;
      const change = (value: string) => act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await change('0');
      expect(button('采纳开壳')).toBeUndefined();
      expect(button('检查嘴边开壳').disabled).toBe(true);
      await change('2');
      await act(() => button('检查嘴边开壳').click());
      expect(panel.querySelector('output')?.textContent).toContain('离手 F7');
      await act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      expect(field.value).toBe('2');
      expect(button('采纳开壳')).toBeUndefined();
      await change('3');
      expect(button('检查嘴边开壳').disabled).toBe(false);
      await act(() => button('检查嘴边开壳').click());
    }
    await act(() => button('预览开壳').click());
    expect(onPreview.mock.calls[0]?.[1]).toBe(frameTimeMs(5));
    expect(editor.getEditingSnapshot()).toBe(snapshot);
    await act(() => follow.click());
    expect(button('采纳开壳')).toBeUndefined();
    await act(() => follow.click());
    await act(() => button('检查嘴边开壳').click());
    await act(() => button('采纳开壳').click());
    expect(editor.getEditingSnapshot()!.project.shots).toEqual(onPreview.mock.calls[0]?.[0].shots);
    const companionMotion = (source: typeof shot) => source.layers.find(l => l.id === input.companionIds[0])!.shotMotion;
    expect(companionMotion(editor.getEditingSnapshot()!.project.shots[0]!)).not.toEqual(companionMotion(shot));
    const adjusted = editor.getEditingSnapshot()!;
    const recut = adjusted.project.shots[0]!;
    await act(() => root.render(createElement(PropHandoffControl, { snapshot: adjusted, shot: recut,
      layer: recut.layers.find(l => l.id === input.propId)!, suspended: false, onPreview })));
    await act(() => button('检查嘴边开壳').click());
    expect(panel.querySelector('output')?.textContent).toContain('未移动');
    expect(panel.querySelector('output')?.textContent).not.toContain('→');
    expect(panel.querySelector('output')?.textContent).toContain('0.10 px');
    expect(button('采纳开壳')).toBeUndefined();
    expect(editor.history.getSnapshot().undoCount).toBe(1);
    await act(() => { editor.undo(); });
    expect(editor.getEditingSnapshot()!.project.shots).toEqual(snapshot.project.shots);
  } finally {
    await act(() => root.unmount());
    editor.clear(); container.remove(); vi.unstubAllGlobals();
  }
});

it.each([false, true])('keeps F4 ownership while rearranging releases after project round-trip (legacy ledger: %s)', async (legacy) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const { project, shotId, input } = handoffFixture();
    const sequenceId = crypto.randomUUID(), occurrenceId = crypto.randomUUID();
    const duration = project.shots.find(row => row.id === shotId)!.durationMs;
    const plan = planPropHandoff({ ...project, activeEditorialSequenceId: sequenceId, editorialSequences: [{
      id: sequenceId, name: '先争抢后接续', occurrences: [{ id: occurrenceId, shotId, sourceInMs: 0, sourceOutMs: duration }],
    }] }, shotId, { ...input, editorialCut: { sequenceId, occurrenceId, frame: 8 } });
    const stored = ProjectSchema.parse(JSON.parse(JSON.stringify(plan.project, (key, value) =>
      legacy && key === 'handoffTiming' ? undefined : value)));
    editor.open('/workbench-test.pandastage', stored);
    shotStore.select(shotId);
    selectionStore.setSelectedLayerIds([input.propId], input.propId);
    timelineUiStore.seek(frameTimeMs(5), duration);
    const snapshot = editor.getEditingSnapshot()!;
    const shot = snapshot.project.shots.find(row => row.id === shotId)!;
    const prop = shot.layers.find(row => row.id === input.propId)!;
    await act(async () => root.render(createElement(PropHandoffControl, { snapshot, shot, layer: prop, suspended: false })));
    container.querySelector('details')!.open = true;
    const button = (label: string) => [...container.querySelectorAll('button')].find(row => row.textContent === label)!;
    const first = container.querySelector<HTMLInputElement>('input[aria-label="起手者松手间隔帧"]')!;
    const second = container.querySelector<HTMLInputElement>('input[aria-label="接手者松手间隔帧"]')!;
    expect([first.value, second.value]).toEqual(['6', '9']);
    const replace = async (field: HTMLInputElement, value: string) => {
      await act(async () => field.focus());
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    };
    await replace(first, '9');
    await replace(second, '6');
    await act(async () => button('从播放头检查握持与脱手').click());
    expect(container.querySelector('output')?.textContent).toContain('4 帧');
    expect(editor.getEditingSnapshot()).toBe(snapshot);
    await act(async () => button('采纳交接').click());
    const updated = editor.getEditingSnapshot()!.project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.propId)!;
    const actorAt = (frame: number) => resolveLayerParentBindingAtTime(updated, frameTimeMs(frame)).parentLayerId;
    expect([actorAt(3), actorAt(4), actorAt(7)]).toEqual([input.first.actorId, input.second.actorId, input.first.actorId]);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  } finally {
    await act(async () => root.unmount());
    editor.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it.each([[800, 19], [625, 14]])('extends only the new adjacent continuation to the last visible frame at %i ms', async (durationMs, last) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const { project, shotId, input } = handoffFixture();
    const bounded = new ShotService().setDuration(project, shotId, durationMs);
    const staged = new ShotService().duplicate(bounded, shotId);
    const right = staged.shots[staged.shots.findIndex(row => row.id === shotId) + 1]!;
    const ordinary = planPropHandoff(staged, shotId, input);
    editor.open('/adjacent-handoff.pandastage', ProjectSchema.parse(JSON.parse(JSON.stringify(ordinary.project))));
    shotStore.select(shotId);
    selectionStore.setSelectedLayerIds([input.propId], input.propId);
    timelineUiStore.seek(frameTimeMs(1), durationMs);
    const snapshot = editor.getEditingSnapshot()!;
    const shot = snapshot.project.shots.find(row => row.id === shotId)!;
    const layer = shot.layers.find(row => row.id === input.propId)!;
    await act(() => root.render(createElement(PropHandoffControl, { snapshot, shot, layer, suspended: false })));
    const button = (label: string) => [...container.querySelectorAll('button')].find(row => row.textContent === label)!;
    const check = async (label: string) => {
      const item = [...container.querySelectorAll('label')].find(row => row.textContent?.includes(label))!;
      await act(() => item.querySelector('input')!.click());
    };
    await check('核对下一镜飞出衔接');
    await check('在下一镜未编排的同道具写入飞出接续');
    await act(() => button('从播放头检查握持与脱手').click());
    expect(container.querySelector('output')?.textContent, container.querySelector('[role=alert]')?.textContent).toContain('下一镜衔接已核对');
    expect(editor.getEditingSnapshot()).toBe(snapshot);
    await act(() => button('采纳交接').click());
    const after = editor.getEditingSnapshot()!.project;
    const updated = after.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.propId)!;
    expect(updated.contactPasses).toEqual(expect.arrayContaining([expect.objectContaining({
      handoffLink: expect.objectContaining({ kind: 'adjacent', frame: last, rightShotId: right.id }),
      handoffTiming: expect.objectContaining({ flightEndFrame: last, leadSwitchFrame: 4, first: input.first, second: input.second }),
    })]));
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  } finally {
    await act(() => root.unmount());
    editor.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('exposes the exact catch route with only one actor and one grip without exposing two-person handoff', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const { project, shotId, input } = handoffFixture();
    const solo = ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : { ...shot,
      layers: shot.layers.filter(row => row.id !== input.first.actorId).map(row => row.id !== input.propId ? row : {
        ...row, contactMarks: row.contactMarks?.filter(mark => mark.id === input.second.markId),
      }),
    }) });
    editor.open('/single-catch.pandastage', solo);
    shotStore.select(shotId);
    selectionStore.setSelectedLayerIds([input.propId], input.propId);
    const snapshot = editor.getEditingSnapshot()!;
    const shot = snapshot.project.shots.find(row => row.id === shotId)!;
    const layer = shot.layers.find(row => row.id === input.propId)!;
    timelineUiStore.seek(frameTimeMs(12), shot.durationMs);
    await act(async () => root.render(createElement(PropHandoffControl, { snapshot, shot, layer, suspended: false })));
    expect(container.textContent).toContain('用已编好的飞行接住');
    expect(container.textContent).not.toContain('从播放头检查握持与脱手');
    const [hand, grip] = container.querySelectorAll('select');
    expect(grip?.value).toBe(input.second.markId);
    expect(hand?.options).toHaveLength(2);
    await act(async () => {
      hand!.value = input.second.actorId + ':' + input.second.handId;
      hand!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const button = [...container.querySelectorAll('button')].find(row => row.textContent === '检查播放头的接住点')!;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(container.querySelector('[role=alert]')?.textContent).toContain('不会吸附修正');
    expect(editor.getEditingSnapshot()).toBe(snapshot);
    const generate = [...container.querySelectorAll('label')].find(label => label.textContent?.includes('从起点生成接住弧线'))!;
    await act(async () => generate.querySelector('input')!.click());
    const prepare = [...container.querySelectorAll('button')].find(row => row.textContent === '生成并检查接住弧线')!;
    await act(async () => prepare.click());
    expect(container.querySelector('output')?.textContent).toContain('F12 接住');
    expect(editor.getEditingSnapshot()).toBe(snapshot);
    const accept = [...container.querySelectorAll('button')].find(row => row.textContent === '采纳接住')!;
    await act(async () => accept.click());
    const adopted = editor.getEditingSnapshot()!.project.shots.find(row => row.id === shotId)!.layers.find(row => row.id === input.propId)!;
    expect(resolveLayerParentBindingAtTime(adopted, frameTimeMs(9)).parentLayerId).toBeUndefined();
    expect(resolveLayerParentBindingAtTime(adopted, frameTimeMs(12)).parentLayerId).toBe(input.second.actorId);
    expect(adopted.shotMotion?.tracks.some(track => track.keys.some(key => key.timeMs === frameTimeMs(9)))).toBe(true);
    expect(editor.history.getSnapshot().undoCount).toBe(1);
  } finally {
    await act(async () => root.unmount());
    editor.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});

it('never silently downgrades a selected primary hand switch after the receiving hand disappears', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  try {
    const { project, shotId, input } = handoffFixture();
    editor.open('/primary-switch-stale.pandastage', project);
    shotStore.select(shotId);
    selectionStore.setSelectedLayerIds([input.propId], input.propId);
    timelineUiStore.seek(frameTimeMs(12), project.shots.find(row => row.id === shotId)!.durationMs);
    const render = async () => {
      const snapshot = editor.getEditingSnapshot()!;
      const shot = snapshot.project.shots.find(row => row.id === shotId)!;
      const layer = shot.layers.find(row => row.id === input.propId)!;
      await act(async () => root.render(createElement(PropHandoffControl, { snapshot, shot, layer, suspended: false })));
    };
    const label = (name: string) => [...container.querySelectorAll('label')].find(row => row.textContent?.startsWith(name))!;
    const select = async (name: string, value: string) => {
      const field = label(name).querySelector('select')!;
      await act(async () => {
        field.value = value;
        field.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    const first = input.first.actorId + ':' + input.first.handId;
    const second = input.second.actorId + ':' + input.second.handId;
    const prepare = async () => {
      const button = [...container.querySelectorAll('button')].find(row => row.textContent === '检查局部握持修复')!;
      await act(async () => button.click());
    };
    await render();
    await act(async () => label('仅修复指定握持区').querySelector('input')!.click());
    await select('接住手骨', first);
    await select('交接后主握持手', second);
    // A now-identical primary is explicit too; it must not become "no switch".
    await select('接住手骨', second);
    await prepare();
    expect(container.querySelector('[role=alert]')?.textContent).toContain('不能与原主握持手相同');
    await select('接住手骨', first);
    await act(async () => editor.updateProject(ProjectSchema.parse({ ...project, shots: project.shots.map(shot => shot.id !== shotId ? shot : {
      ...shot, layers: shot.layers.filter(row => row.id !== input.second.actorId),
    }) }), '移除接手角色'));
    await render();
    const snapshot = editor.getEditingSnapshot()!;
    const incoming = label('交接后主握持手').querySelector('select')!;
    expect(incoming.value).toBe(second);
    expect(incoming.selectedOptions[0]?.textContent).toContain('已失效');
    await prepare();
    expect(container.querySelector('[role=alert]')?.textContent).toContain('重新选择接手');
    expect(container.querySelector('output')).toBeNull();
    expect(editor.getEditingSnapshot()).toBe(snapshot);
    expect(label('接住手骨').querySelector('select')?.value).toBe(first);
    // Explicitly choosing no switch is permitted; failure must not discard the draft.
    await select('交接后主握持手', '');
    expect(label('交接后主握持手').querySelector('select')?.value).toBe('');
  } finally {
    await act(async () => root.unmount());
    editor.clear();
    container.remove();
    vi.unstubAllGlobals();
  }
});
