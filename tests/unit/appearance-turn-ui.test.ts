// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { frameTimeMs } from '../../src/domain/timeline/frame-grid';
import { AppearanceTurnControl } from '../../src/renderer/features/properties/AppearanceTurnControl';
import { timelineUiStore } from '../../src/renderer/features/timeline/timelineUiStore';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { appearanceTurnFixture } from '../helpers/appearanceTurnFixture';

it('uses the real checks and previews without writing, then retimes the two original events from the later playhead', async () => {
  const { project, input, shotId } = appearanceTurnFixture();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const preview = vi.fn();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editorProjectStore.open('/fixture.pandastage', project);
  shotStore.select(shotId);
  const render = () => {
    const snapshot = editorProjectStore.getEditingSnapshot()!;
    const shot = snapshot.project.shots.find(row => row.id === shotId)!;
    return act(async () => root.render(createElement(AppearanceTurnControl, {
      snapshot, shot, layer: shot.layers.find(row => row.id === input.layerId)!, suspended: false, onPreview: preview,
    })));
  };
  const pick = (label: string, value: string) => act(async () => {
    const node = [...host.querySelectorAll('label')].find(row => row.textContent?.startsWith(label))!.querySelector('select')!;
    node.value = value;
    node.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const press = (label: string) => act(async () => {
    const node = [...host.querySelectorAll('button')].find(row => row.textContent === label);
    expect(node).toBeDefined();
    node!.click();
  });
  try {
    const before = editorProjectStore.getSnapshot()!;
    timelineUiStore.seek(frameTimeMs(7), project.shots.find(row => row.id === shotId)!.durationMs);
    await render();
    await pick('转面装配', input.skinId!);
    await pick('支撑脚', input.supports[0]!.boneId);
    await pick('同深度地线', input.supports[0]!.layerId + ':' + input.supports[0]!.markId);
    await pick('持握手', input.grip.handBoneId);
    await pick('已有挂接的握点', input.grip.propLayerId + ':' + input.grip.markId);
    await pick('视线目标', input.look.targetLayerId);
    await press('从播放头核对转身');
    await press('从换向前一帧预览');
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ id: project.id }), frameTimeMs(6));
    expect(editorProjectStore.getSnapshot()).toBe(before);
    await press('采纳此段转面');
    const first = editorProjectStore.getSnapshot()!.project.shots.find(row => row.id === shotId)!
      .timelineEvents.find(row => row.type === 'character-skin')!;
    await act(async () => timelineUiStore.seek(frameTimeMs(8), project.shots.find(row => row.id === shotId)!.durationMs));
    await render();
    await pick('移动旧换面与恢复点', first.id);
    await press('从播放头核对转身');
    await press('采纳此段转面');
    const later = editorProjectStore.getSnapshot()!.project.shots.find(row => row.id === shotId)!
      .timelineEvents.filter(row => row.type === 'character-skin');
    expect(later[0]).toMatchObject({ id: first.id, startMs: frameTimeMs(8) });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
