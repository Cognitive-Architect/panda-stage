// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ImpactReworkControls, type ImpactReworkEntry } from '../../src/renderer/shell/ImpactReworkControls';
import { editorProjectStore } from '../../src/renderer/stores/EditorProjectStore';
import { shotStore } from '../../src/renderer/stores/shotStore';
import { impactReworkFixture, NEW_SOUND } from '../helpers/impactReworkFixture';

it('discards prior preview and selections when the same occurrence is reopened from another delivery time', async () => {
  const { project, locator, sound } = impactReworkFixture();
  const first: ImpactReworkEntry = { jobId: crypto.randomUUID(), outputTimeMs: 43000, locator,
    sounds: [{ clipId: sound.clipId, assetId: sound.expectedAssetId, assetSha256: '0'.repeat(64), name: '拍桌' }] };
  const later: ImpactReworkEntry = { ...first, jobId: crypto.randomUUID(), outputTimeMs: 43042,
    locator: { ...locator, sequenceTimeMs: 43042, sourceTimeMs: 5084 } };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const preview = vi.fn(() => true);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  editorProjectStore.open('/fixture.pandastage', project);
  shotStore.select(locator.shotId);
  const render = (entry: ImpactReworkEntry) =>
    act(async () => root.render(createElement(ImpactReworkControls, { entry, visible: true, onPreview: preview })));
  const choose = (index: number, value: string) => act(async () => {
    const node = host.querySelectorAll('select')[index]!;
    node.value = value;
    node.dispatchEvent(new Event('change', { bubbles: true }));
  });
  try {
    await render(first);
    await choose(1, sound.clipId);
    await choose(2, NEW_SOUND);
    const plan = [...host.querySelectorAll('button')].find(button => button.textContent === '查影响并准备返工')!;
    await act(async () => plan.click());
    expect(host.textContent).toContain('只采纳到本次出镜');
    await render(later);
    expect(host.textContent).toContain('源 5084 ms');
    expect(host.textContent).not.toContain('只采纳到本次出镜');
    expect(host.querySelectorAll('select')[1]?.value).toBe('');
    expect(preview).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    editorProjectStore.clear();
    vi.unstubAllGlobals();
  }
});
