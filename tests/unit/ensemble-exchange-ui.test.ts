// @vitest-environment happy-dom
import { deleteActionRecipe } from '../../src/domain/actions/action-recipe';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { captureEnsembleExchange } from '../../src/domain/actions/ensemble-exchange';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { EnsembleRecipeControls } from '../../src/renderer/features/actions/EnsembleRecipeControls';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { ensembleExchangeFixture } from '../helpers/ensembleExchangeFixture';

it('calibrates replacement roles and plays the chosen exchange through the existing ensemble controls without writing', async () => {
  const f = ensembleExchangeFixture();
  const saved = captureEnsembleExchange(f.project, f.shotId, '可替换工资条', f.capture);
  const shot = saved.project.shots.find(row => row.id === f.targetId)!;
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const show = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editorProjectStore.open('/fixture.pandastage', saved.project);
  shotStore.select(shot.id);
  timelineUiStore.seek(frameTimeMs(1), shot.durationMs);
  const choose = async (label: string, value: string) => act(async () => {
    const field = Array.from(host.querySelectorAll('label')).find(row => row.textContent?.startsWith(label))?.querySelector('select');
    expect(field).toBeDefined();
    field!.value = value;
    field!.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    const before = editorProjectStore.getSnapshot()!;
    await act(async () => root.render(createElement(EnsembleRecipeControls, {
      project: before.project, shot, initialRecipeId: saved.recipeId, onPreview: show,
    })));
    await choose('起手主导位', f.slotBindings.first);
    await choose('接手位', f.slotBindings.second);
    await choose('可替换物件', f.slotBindings.prop);
    await choose('起手动作的手', f.config.first.handId);
    await choose('接手动作的手', f.config.second.handId);
    await choose('替换物起手握点', f.slotBindings.prop + ':' + f.config.first.markId);
    await choose('替换物接手握点', f.slotBindings.prop + ':' + f.config.second.markId);
    await choose('新场景桌面', f.config.table.layerId + ':' + f.config.table.markId);
    await choose('锁定落点', f.config.plate.layerId + ':' + f.config.plate.markId);
    await choose('目标碰撞音', f.config.soundId);
    await choose('待触发的隐藏反应物', f.config.reactionLayerId);
    const preview = [...host.querySelectorAll('button')].find(row => row.textContent === '预演多人表演')!;
    await act(async () => preview.click());
    expect(host.textContent).toContain('一个声画联动');
    expect(show).toHaveBeenCalledOnce();
    expect(editorProjectStore.getSnapshot()).toBe(before);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('retains the saved partial receipt when cancelling an independent camera continuation preview', async () => {
  const f = ensembleExchangeFixture();
  const source = f.project.shots.find(row => row.id === f.shotId)!;
  const actors = source.layers.filter(layer => layer.source.kind === 'character').slice(0, 2).map((actor, i) => ({ ...actor, name: '运镜演员' + (i + 1) }));
  const keys = Array.from({ length: 49 }, (_, i) => ({ timeMs: i * 125, centerX: 500 + i, centerY: 300,
    zoom: 1.6, rotationDeg: 0, interpolationToNext: 'linear' as const }));
  const shot = { ...source, layers: source.layers.map(layer => actors.find(actor => actor.id === layer.id) ?? layer), durationMs: 7000, camera: { mode: 'manual' as const, keys }, timelineEvents: [], dialogues: [], audioClips: [], effectCues: [] };
  const project = { ...f.project, shots: f.project.shots.map(row => row.id === shot.id ? shot : row) };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editorProjectStore.open('/fixture.pandastage', project);
  timelineUiStore.seek(0, shot.durationMs);
  const clickLabel = (label: string) => act(async () => {
    const extraction = [...host.querySelectorAll('summary')].find(row => row.textContent === '从现有多人表演提取')?.parentElement;
    const field = [...extraction!.querySelectorAll('label')].find(row => row.textContent === label)?.querySelector('input');
    expect(field, label).toBeDefined();
    field!.click();
  });
  const clickButton = (label: string) => act(async () => {
    const field = [...host.querySelectorAll('button')].find(row => row.textContent === label);
    expect(field, label).toBeDefined();
    expect(field!.disabled, label).toBe(false);
    if (field!.type === 'submit') field!.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    else field!.click();
  });
  const render = () => act(async () => root.render(createElement(EnsembleRecipeControls, {
    project: editorProjectStore.getSnapshot()!.project, shot,
  })));
  try {
    await render();
    const disabled = [...host.querySelectorAll('button')].find(row => row.textContent === '预览提取')!;
    expect(disabled.disabled).toBe(true);
    await clickLabel('只选可搬用的步骤类型');
    await clickLabel('独立机位键');
    await clickButton('预览提取');
    expect(host.textContent).toContain('尚余 1 步');
    await clickButton('保存为可发布配方');
    await render();
    const afterSave = editorProjectStore.getSnapshot();
    expect(host.textContent).toContain('已保存 48 步');
    await clickButton('预览下一批');
    expect(host.textContent).toContain('可保存 1 步');
    await clickButton('取消预览');
    expect(host.textContent).toContain('尚余 1 步');
    expect(host.textContent).toContain('已保存 48 步');
    expect(editorProjectStore.getSnapshot()).toBe(afterSave);
    await clickButton('预览下一批');
    await act(async () => { expect(editorProjectStore.undo()).toBe(true); });
    await render();
    await clickButton('取消预览');
    expect(host.textContent).not.toContain('已保存 48 步');
    expect(host.textContent).not.toContain('尚余 1 步');
    expect(host.textContent).not.toContain('已保留上批已保存配方');
    await act(async () => { expect(editorProjectStore.redo()).toBe(true); });
    await render();
    await clickButton('预览提取');
    await clickButton('预览下一批');
    await clickButton('保存为可发布配方');
    await render();
    const tail = editorProjectStore.getSnapshot()!.project.actionRecipes!.at(-1)!;
    expect(tail.ensemble!.roles).toEqual([]);
    expect(tail.ensemble!.steps).toMatchObject([{ kind: 'camera-key' }]);
    await act(async () => { editorProjectStore.editProject(p => deleteActionRecipe(p, tail.id), '删除配方'); });
    await render();
    expect(host.textContent).toContain('可保存 1 步');
    expect(host.textContent).not.toContain('已保存 1 步');
    expect(host.textContent).not.toContain('本批配方已存入工程');
    await clickButton('取消预览');
    expect(host.textContent).not.toContain('已保留上批已保存配方');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});

it('allows an explicit single actor expression selection through the existing extraction workbench', async () => {
  const f = ensembleExchangeFixture();
  const original = f.project.shots.find(row => row.id === f.shotId)!;
  const actor = original.layers.find(layer => layer.source.kind === 'character')!;
  if (actor.source.kind !== 'character') throw new Error('missing fixture actor');
  const characterId = actor.source.characterId;
  const expression = f.project.characters.find(row => row.id === characterId)?.expressions?.[0];
  if (!expression) throw new Error('missing fixture expression');
  const event = { id: crypto.randomUUID(), layerId: actor.id, type: 'expression' as const, expressionId: expression.id, startMs: 0, endMs: 125 };
  const shot = { ...original, timelineEvents: [event], dialogues: [], audioClips: [], effectCues: [] };
  const project = { ...f.project, shots: f.project.shots.map(row => row.id === shot.id ? shot : row) };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editorProjectStore.open('/fixture.pandastage', project);
  timelineUiStore.seek(0, shot.durationMs);
  const click = (label: string) => act(async () => {
    const panel = [...host.querySelectorAll('summary')].find(row => row.textContent === '从现有多人表演提取')!.parentElement!;
    const input = [...panel.querySelectorAll('label')].find(row => row.textContent === label)?.querySelector('input');
    expect(input, label).toBeDefined();
    input!.click();
  });
  try {
    const before = editorProjectStore.getSnapshot()!;
    await act(async () => root.render(createElement(EnsembleRecipeControls, { project: before.project, shot })));
    await click(actor.name);
    await click('只选可搬用的步骤类型');
    await click('表情');
    const button = [...host.querySelectorAll('button')].find(row => row.textContent === '预览提取')!;
    expect(button.disabled).toBe(false);
    await act(async () => button.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect(host.textContent).toContain('actor-1 · expression · 0 ms');
    expect(editorProjectStore.getSnapshot()).toBe(before);
    const save = [...host.querySelectorAll('button')].find(row => row.textContent === '保存为可发布配方')!;
    await act(async () => save.click());
    expect(editorProjectStore.getSnapshot()!.project.actionRecipes?.at(-1)?.ensemble?.steps)
      .toMatchObject([{ kind: 'expression', preferredName: expression.name }]);
    expect(editorProjectStore.getSnapshot()!.project.shots).toEqual(before.project.shots);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
