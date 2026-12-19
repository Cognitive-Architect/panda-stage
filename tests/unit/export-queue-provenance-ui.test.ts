// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ExportQueueDialog } from '../../src/renderer/shell/ExportQueueDialog';

it('uses the review playhead to query frozen delivery evidence and opens the specific retained rehearsal', async () => {
  const ids = { projectId: crypto.randomUUID(), jobId: crypto.randomUUID(), shotId: crypto.randomUUID(), draftId: crypto.randomUUID() };
  const openDraft = vi.fn();
  const openImpact = vi.fn();
  const occurrenceId = crypto.randomUUID();
  const sequenceId = crypto.randomUUID();
  const send = vi.fn(async (action: { kind: string }) => action.kind === 'list' ? {
    ok: true, data: { offset: 0, total: 1, items: [{
      jobId: ids.jobId, projectId: ids.projectId, projectName: '试片', state: 'completed', canReview: true,
      outputPath: '/render/a.mp4', format: 'mp4', media: { video: 'h264', audio: 'aac', durationMs: 1200, fps: 24, width: 640, height: 360, warnings: [] },
    }] },
  } : {
    ok: true, data: { status: 'frozen', jobId: ids.jobId, sequenceName: '旧剪辑', revision: 8, projectId: ids.projectId, frameIndex: 12, sequenceId, sequenceTimeMs: 4500, outputTimeMs: 500,
      picture: [{ shotId: ids.shotId, occurrenceId, contentSha256: '6'.repeat(64), startMs: 4000, endMs: 5000, sourceInMs: 0, sourceOutMs: 2000, reverse: false, shotName: '片尾', sourceTimeMs: 500, index: 1,
        role: 'single', rate: 2, selectionReason: '晚 1 拍', rehearsalDraftId: ids.draftId }],
      audioEvidence: 'stream-present', sound: [{ id: crypto.randomUUID(), assetId: crypto.randomUUID(), assetSha256: 'a'.repeat(64),
        name: '前镜配音', role: 'dialogue', startMs: 4400, endMs: 4700, offsetMs: 150, sourceTimeMs: 250, rate: 1, reverse: false,
        volume: 1, gain: 1, origin: { kind: 'occurrence', shotId: ids.shotId, occurrenceId: crypto.randomUUID(),
          clipId: crypto.randomUUID(), index: 0, shotName: '冻结前镜', selectionReason: '只保留前镜尾音', reasonScope: 'occurrence' } }], omittedSounds: 0 },
  });
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('pandaStage', { exportPreparation: { queue: send } });
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find(row => row.getAttribute('aria-label') === label || row.textContent === label)!;
    expect(button).toBeDefined();
    await act(async () => button.click());
  };
  try {
    await act(async () => root.render(createElement(ExportQueueDialog, {
      onClose: () => undefined, currentProjectId: ids.projectId, openDraft, openImpact,
    })));
    await click('检查与交付');
    const time = host.querySelector<HTMLInputElement>('[aria-label="画格秒数"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(time, '0.5');
      time.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('查这一刻的来源');
    expect(send).toHaveBeenLastCalledWith({ kind: 'provenance', jobId: ids.jobId, timeMs: 500 });
    expect(host.querySelector('[aria-label="交付来源"]')?.textContent).toContain('出镜 2 · 片尾');
    expect(host.querySelector('[aria-label="交付来源"]')?.textContent).toContain('晚 1 拍');
    expect(host.querySelector('[aria-label="交付来源"]')?.textContent).toContain('出镜 1 · 冻结前镜 · 选用说明：只保留前镜尾音');
    await click('打开关联排练');
    expect(openDraft).toHaveBeenCalledWith({ projectId: ids.projectId, shotId: ids.shotId, draftId: ids.draftId });
    await click('返工这次出镜');
    expect(openImpact).toHaveBeenCalledWith({ locator: { projectId: ids.projectId, sequenceId, occurrenceId, shotId: ids.shotId,
      takeId: undefined, contentSha256: '6'.repeat(64), sequenceTimeMs: 4500, sourceTimeMs: 500, startMs: 4000, endMs: 5000, sourceInMs: 0,
      sourceOutMs: 2000, rate: 2, reverse: false }, jobId: ids.jobId, outputTimeMs: 500, sounds: [] });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
