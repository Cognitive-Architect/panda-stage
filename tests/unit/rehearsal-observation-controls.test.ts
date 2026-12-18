// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { RehearsalObservationControls } from '../../src/renderer/shell/RehearsalObservationControls';

it('uses the Timeline F20–F38 range and the same missing F23 in the workbench and Agent request', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const setId = crypto.randomUUID();
  const shotId = crypto.randomUUID();
  const candidateId = crypto.randomUUID();
  const session = { sessionId: crypto.randomUUID(), projectId: crypto.randomUUID(), instanceId: 1 };
  const submit = vi.fn(async () => ({
    ok: true as const,
    data: { revision: 4, status: 'partial', playbackAvailable: true,
      candidates: [{ id: candidateId, label: '版本 A', completedFrames: 18, totalFrames: 19,
        missing: [{ startFrame: 23, endFrame: 23 }] }] },
  }));
  try {
    const render = (revision: number) => act(async () => root.render(createElement(RehearsalObservationControls, {
      setId, shotId, revision, session, candidates: [{ id: candidateId, label: '版本 A' }],
      currentFrame: 20, frameCount: 72, output: { width: 320, height: 240 }, submit,
    })));
    await render(4);
    const [start, end] = host.querySelectorAll<HTMLInputElement>('input[type=number]');
    expect([start?.value, end?.value, start?.min, end?.max]).toEqual(['20', '38', '0', '43']);
    const button = [...host.querySelectorAll('button')].find(row => row.textContent === '连续对照');
    expect(button).toBeDefined();
    await act(async () => button!.click());
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      continuous: { startFrame: 20, endFrame: 38 },
    }));
    expect(host.textContent).toContain('缺 F23');

    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setValue.call(start, '');
      start!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(start?.value).toBe('');
    expect(button?.disabled).toBe(true);
    await render(5);
    expect(host.textContent).not.toContain('缺 F23');
    expect(host.textContent).not.toContain('播放对照');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
