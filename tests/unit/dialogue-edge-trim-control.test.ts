// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DialogueEdgeTrimControl } from '../../src/renderer/features/dialogue/DialogueEdgeTrimControl';
import type { AudioAsset, AudioClip } from '../../src/domain/models';

vi.mock('../../src/renderer/features/assets/AssetAudioPreview', () => ({
  AssetAudioPreview: ({ startMs, endMs }: { startMs: number; endMs: number }) =>
    createElement('output', null, `${startMs}: ${endMs}`),
}));

it('previews once before adoption, rechecks source bounds, and refuses a stale editor', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const analyzeDialogueSilence = vi.fn(async () => [[0, 200], [400, 500], [800, 1000]]);
  vi.stubGlobal('pandaStage', { assets: { analyzeDialogueSilence } });
  const asset: AudioAsset = { kind: 'audio', id: 'a', name: '录音', mimeType: 'audio/wav',
    relativePath: 'assets/a.wav', sha256: 'a'.repeat(64), durationMs: 1000 };
  const clip: AudioClip = { id: 'clip', role: 'dialogue', name: '行', assetId: asset.id,
    offsetMs: 0, startMs: 10, endMs: 1010, volume: 1 };
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const apply = vi.fn();
  let current = true;
  const click = (label: string) => act(async () => {
    [...host.querySelectorAll('button')].find(button => button.textContent === label)!.click();
  });
  try {
    await act(async () => root.render(createElement(DialogueEdgeTrimControl, {
      projectRoot: '/project', asset, clip, isCurrent: () => current, apply,
    })));
    await click('检查首尾静音');
    expect(apply).not.toHaveBeenCalled();
    await click('试听裁切前');
    expect(host.querySelector('output')?.textContent).toBe('0: 1000');
    await click('试听建议');
    expect(host.querySelector('output')?.textContent).toBe('175: 825');
    analyzeDialogueSilence.mockResolvedValueOnce([[0, 250], [400, 500], [800, 1000]]);
    await click('应用首尾裁切');
    expect(apply).not.toHaveBeenCalled();
    expect(host.textContent).toContain('重新核对试听');
    analyzeDialogueSilence.mockResolvedValueOnce([[0, 250], [400, 500], [800, 1000]]);
    await click('应用首尾裁切');
    expect(apply).toHaveBeenCalledExactlyOnceWith({ sourceStartMs: 225, sourceEndMs: 825 });
    current = false;
    await click('应用首尾裁切');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(analyzeDialogueSilence).toHaveBeenLastCalledWith({ projectRoot: '/project', assetId: 'a', sha256: asset.sha256, purpose: 'trim' });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
