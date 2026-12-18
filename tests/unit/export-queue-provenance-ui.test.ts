// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ExportQueueDialog } from '../../src/renderer/shell/ExportQueueDialog';

it('uses the review playhead to query frozen delivery evidence and opens the specific retained rehearsal', async () => {
  const ids = { projectId: crypto.randomUUID(), jobId: crypto.randomUUID(), shotId: crypto.randomUUID(), draftId: crypto.randomUUID() };
  const openDraft = vi.fn();
  const send = vi.fn(async (action: { kind: string }) => action.kind === 'list' ? {
    ok: true, data: { offset: 0, total: 1, items: [{
      jobId: ids.jobId, projectId: ids.projectId, projectName: '试片', state: 'completed', canReview: true,
      outputPath: '/render/a.mp4', format: 'mp4', media: { video: 'h264', audio: 'aac', durationMs: 1200, fps: 24, width: 640, height: 360, warnings: [] },
    }] },
  } : {
    ok: true, data: { status: 'frozen', sequenceName: '旧剪辑', revision: 8, projectId: ids.projectId, frameIndex: 12,
      picture: [{ shotId: ids.shotId, occurrenceId: crypto.randomUUID(), shotName: '片尾', sourceTimeMs: 500, index: 1,
        role: 'single', rate: 1, selectionReason: '晚 1 拍', rehearsalDraftId: ids.draftId }],
      audioEvidence: 'stream-present', sound: [], omittedSounds: 0 },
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
      onClose: () => undefined, currentProjectId: ids.projectId, openDraft,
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
    await click('打开关联排练');
    expect(openDraft).toHaveBeenCalledWith({ projectId: ids.projectId, shotId: ids.shotId, draftId: ids.draftId });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
