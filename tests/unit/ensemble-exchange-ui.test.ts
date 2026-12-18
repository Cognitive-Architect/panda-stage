// @vitest-environment happy-dom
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
