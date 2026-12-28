// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ArsenalSpriteSheet } from '../../src/renderer/features/assets/ArsenalSpriteSheet';
import { editorProjectStore as store } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import type { FlaLibraryOperation } from '../../src/shared/fla-library-api';
import { buildProject, IDS } from './domain/testProject';

it('shares one sheet during playback and adopts the selected crop order and grid', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const file = { relativePath: '图册/芽芽.png', sourceVersion: 'v1' };
  const frames = [1, 2, 3, 4].map(number => ({ ...file, number }));
  const cells = frames.map((_, i) => ({ x: i % 2 * 90, y: Math.floor(i / 2) * 80, width: 90, height: 80 }));
  const invoke = vi.fn(async (op: FlaLibraryOperation) => {
    if (op.kind !== 'media-preview' || !op.sequence?.sheet) throw Error('The source picture must not reload per frame');
    const chosen = op.sequence.atlasAction === 'blink' ? [3, 1, 3] : [0, 1, 2, 3];
    return { kind: 'media-preview' as const, sequence: { prefix: '芽芽', count: chosen.length, first: 1, last: 4, missing: 0,
      duplicates: 0, issues: [], frames: chosen.map(i => frames[i]!), next: null,
      atlas: { actions: [{ name: 'blink', count: 3, missing: 0 }, { name: 'bad', count: 2, missing: 1 }],
        ...(op.sequence.atlasAction && { selected: op.sequence.atlasAction }) },
      sheet: { layout: op.sequence.sheet, width: 180, height: 160, cells: chosen.map(i => cells[i]!) } } };
  });
  const library = vi.fn(async () => ({ status: 'media-import', result: { ok: true, status: 'cancelled' } }));
  vi.stubGlobal('pandaStage', { projectResourceImport: { library } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const click = (label: string) => act(async () => {
    const button = Array.from(host.querySelectorAll('button')).find(b => b.ariaLabel === label ||
      b.getAttribute('aria-label') === label || b.textContent?.trim() === label);
    expect(button, label).toBeTruthy();
    button!.click();
  });
  const set = (label: string, value: string) => act(async () => {
    const input = host.querySelector('input[aria-label="' + label + '"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  store.open('D:/test.pandastage', buildProject());
  shotStore.select(IDS.shot);
  try {
    await act(async () => root.render(createElement(ArsenalSpriteSheet, {
      file, src: 'data:image/png;base64,AQ==', libraryToken: 't', locked: false, onBusy: vi.fn(), invoke, onBack: vi.fn(),
    })));
    await set('图集列数', '2');
    await set('图集行数', '2');
    expect(host.querySelectorAll('[aria-label="图集网格"] rect')).toHaveLength(4);
    const reads = invoke.mock.calls.length;
    await click('播放序列');
    await click('暂停序列');
    await set('序列进度', '3');
    expect(host.querySelector('[aria-label="图集单帧"] svg')?.getAttribute('viewBox')).toBe('0 80 90 80');
    await click('剪辑序列');
    await click('设为首帧');
    await click('倒序');
    await set('序列帧率', '8');
    await click('动画入镜');
    expect(library).toHaveBeenCalledWith(expect.objectContaining({ kind: 'sequence-import', imageSequence: {
      sheet: expect.objectContaining({ rows: 2, columns: 2 }), frames: [frames[3], frames[2]], fps: 8,
      placement: { shotId: IDS.shot, startTimeMs: 0 },
    } }));
    expect(invoke.mock.calls).toHaveLength(reads);
    const choice = host.querySelector<HTMLSelectElement>('select[aria-label="图集动作"]')!;
    expect(choice.querySelector('option[value="bad"]')?.hasAttribute('disabled')).toBe(true);
    await act(async () => { choice.value = 'blink'; choice.dispatchEvent(new Event('change', { bubbles: true })); });
    await set('序列帧率', '8');
    await click('动画入镜');
    expect(library).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'sequence-import', imageSequence: {
      sheet: expect.objectContaining({ rows: 2, columns: 2 }), frames: [frames[3], frames[1], frames[3]], fps: 8,
      placement: { shotId: IDS.shot, startTimeMs: 0 },
    } }));
    await click('剪辑序列');
    await click('移除此帧');
    await click('重复此帧');
    await click('动画入镜');
    expect(library).toHaveBeenLastCalledWith(expect.objectContaining({ imageSequence: expect.objectContaining({
      frames: [frames[1], frames[1], frames[3]],
    }) }));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    store.clear();
    vi.unstubAllGlobals();
  }
});
